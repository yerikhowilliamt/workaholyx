import { createHash } from 'node:crypto';
import {
  type ErrorCode,
  errorCodeSchema,
  type OperationReceipt,
  type OperationStatus,
} from '@workaholyx/contracts';
import type { ConfiguredValues } from '../../common/config/configured-values';
import { Prisma } from '../../generated/prisma/client';
import { ApiException } from '../../common/http/exception.filter';
import { uuidv7Timestamp } from '../../common/ids/uuidv7';
import { type PolicyDb, requireWorkspaceMember, type WorkspaceRef } from '../organizations/access';

// Operation receipts (System Design §4.3, §4.8.4; ERD §2.7): one operation ID gives exactly one
// outcome. A command checks the horizon before its transaction, then, inside it and after its
// whole lock chain, runs its work through executeOnce; registered before the chain, two
// duplicates could deadlock (one holding the card row, the other the ID).
//
//   assertWithinHorizon(input.operationId, Date.now(), config.values.operationIds);
//   const intent = { ..., payloadHash: payloadHash('card.move', { cardId }, payload) };
//   const outcome = await runInTransaction(prisma, async ({ tx, lockRows }) => {
//     ... the lock chain ...
//     return executeOnce(tx, intent, async () => {
//       ... a refusal is decided before the first write of the work ...
//       return { status: 'APPLIED', resultRef: { cardId, version } };
//     });
//   }, { label: 'card.move' });
//   return answerOutcome(outcome);                 // after COMMIT, so a refusal stays stored
//
// The insert waits on the primary key for an in-flight transaction with the same ID, then does
// nothing if that one committed. A failure before the transaction or a rollback stores nothing.
// An ID that a reconciliation fenced with a NOT_APPLIED tombstone never runs (reconcileReceipt).
// A duplicate gets its stored outcome without any check here: System Design §4.3 answers it
// subject to the actor's current read authorization and deletion redaction, so a card command
// finds its card (404 when it no longer exists) and checks that the actor may still read it under
// its lock chain, before executeOnce; neither answer is stored.

/** IDs and versions only, never card text (System Design §4.8.4). */
export type ResultRef = Readonly<Record<string, string | number>>;

/**
 * An outcome a command stores and answers again for a duplicate. A refusal about one input names
 * its path (`body.reviewerUserId`), so a duplicate answers the same `errors[].field`.
 * DISPUTE_RECORDED is a command recorded as an objection, because it conflicted (System Design
 * §4.8.2 step 4) or as a manual dispute (FR-36): its `resultRef` holds the case and the objection,
 * and the card and its version for a card or file command, or the comment and its version number
 * for a comment command.
 */
export type Outcome =
  | { readonly status: 'APPLIED'; readonly resultRef: ResultRef }
  | { readonly status: 'DISPUTE_RECORDED'; readonly resultRef: ResultRef }
  | { readonly status: 'REJECTED'; readonly code: ErrorCode; readonly field?: string };

/** What executeOnce answers: an outcome, or the tombstone a reconciliation left for the ID. */
export type StoredOutcome = Outcome | { readonly status: 'NOT_APPLIED' };

/** What binds an operation ID: its actor and command identity, plus the target it records. */
export interface Intent {
  readonly operationId: string;
  readonly actorUserId: string;
  readonly commandType: string;
  readonly payloadHash: Buffer;
  readonly targetType: string;
  readonly targetId: string;
  readonly cardId: string | null;
}

const APPLIED_CODE = 'OK';
const RECORDED_CODE = 'DISPUTE_RECORDED';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// A request field's path, never a value: the stored refusal holds no input text.
const FIELD_PATH = /^body\.[a-zA-Z]{1,40}$/;
const NOT_APPLIED = 'NOT_APPLIED';
/** The command type of a tombstone, which has no payload (empty hash) and no target. */
export const RECONCILE_COMMAND_TYPE = 'operation.reconcile';

/**
 * Throws OPERATION_EXPIRED unless the time inside the UUIDv7 `operationId` is at most
 * `maxAgeSeconds` before `nowMs` and at most `maxFutureSeconds` after it; both bounds are
 * inclusive. `nowMs` is the API process clock, the one the `Date` header reports, read once.
 */
export function assertWithinHorizon(
  operationId: string,
  nowMs: number,
  { maxAgeSeconds, maxFutureSeconds }: ConfiguredValues['operationIds'],
): void {
  const issuedMs = uuidv7Timestamp(operationId).getTime();
  if (nowMs - issuedMs > maxAgeSeconds * 1000 || issuedMs - nowMs > maxFutureSeconds * 1000) {
    throw new ApiException('OPERATION_EXPIRED');
  }
}

function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * JSON with the keys of every object sorted, so key order never changes the text. A property
 * whose value is undefined counts as absent, as in JSON. Throws for a value JSON cannot represent
 * exactly (a Date, Map, class instance, bigint, non-finite number, undefined or a hole in an
 * array), so no two different payloads can share one text.
 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  // Array.from turns a hole into undefined, which throws below; map would skip it.
  if (Array.isArray(value)) return `[${Array.from(value, canonicalJson).join(',')}]`;
  if (typeof value === 'object' && isPlainObject(value)) {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  throw new Error(
    `A payload value has no canonical JSON form: ${Object.prototype.toString.call(value)}.`,
  );
}

/**
 * The payload identity: SHA-256 of the canonical JSON of the command type, the target IDs of the
 * path and the parsed body. The body's `operationId` is left out, so two requests that differ
 * only in their ID, their key order or their spacing are the same intent.
 */
export function payloadHash(
  commandType: string,
  targets: Readonly<Record<string, string>>,
  body: Readonly<Record<string, unknown>>,
): Buffer {
  // canonicalJson drops undefined values, so this removes the key.
  const payload = { ...body, operationId: undefined };
  return createHash('sha256')
    .update(canonicalJson({ commandType, targets, payload }), 'utf8')
    .digest();
}

interface StoredRow {
  readonly actorUserId: string;
  readonly commandType: string;
  readonly payloadHash: Uint8Array;
  readonly status: string;
  readonly outcomeCode: string | null;
  readonly resultRef: ResultRef | null;
}

/**
 * Runs `work` once per operation ID, in the caller's transaction and after its lock chain.
 * A new ID: registers its receipt, runs `work` and stores the outcome `work` returns, all before
 * COMMIT; if `work` throws, the transaction rolls back and nothing is stored. The same ID from the
 * same actor, command type and payload: returns the stored outcome and never runs `work`. Any
 * other actor, command type or payload: throws OPERATION_ID_REUSED. A tombstone of the same actor
 * returns NOT_APPLIED, whatever the command and payload, and never runs `work`.
 *
 * The new row holds a provisional value (APPLIED with no outcome code) until `work` returns; it
 * is completed here before the caller can commit, and can never read as a NOT_APPLIED tombstone.
 */
export async function executeOnce(
  tx: Prisma.TransactionClient,
  intent: Intent,
  work: () => Promise<Outcome>,
): Promise<StoredOutcome> {
  const stored = await registerReceipt(tx, intent);
  if (stored !== null) return stored;
  const outcome = await work();
  await completeReceipt(tx, intent.operationId, outcome);
  return outcome;
}

/** Null when the ID is new and its provisional row was inserted; else the stored outcome. */
async function registerReceipt(
  tx: Prisma.TransactionClient,
  intent: Intent,
): Promise<StoredOutcome | null> {
  const inserted = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO operation_receipts (id, actor_user_id, command_type, payload_hash, target_type,
                                    target_id, card_id, status, outcome_code, result_ref)
    VALUES (${intent.operationId}::uuid, ${intent.actorUserId}::uuid, ${intent.commandType},
            ${intent.payloadHash}, ${intent.targetType}, ${intent.targetId}::uuid,
            ${intent.cardId}::uuid, 'APPLIED', NULL, NULL)
    ON CONFLICT (id) DO NOTHING
    RETURNING id`;
  if (inserted.length === 1) return null;

  // A new statement: at READ COMMITTED it sees the row the conflicting transaction committed.
  const [row] = await tx.$queryRaw<StoredRow[]>`
    SELECT actor_user_id AS "actorUserId", command_type AS "commandType",
           payload_hash AS "payloadHash", status::text AS status,
           outcome_code AS "outcomeCode", result_ref AS "resultRef"
      FROM operation_receipts WHERE id = ${intent.operationId}::uuid`;
  if (row === undefined) throw new Error('The conflicting receipt was not read back.');
  if (row.actorUserId !== intent.actorUserId) throw new ApiException('OPERATION_ID_REUSED');
  // A tombstone records no payload to compare: the ID is fenced for its actor (System Design §4.8.4).
  if (row.status === NOT_APPLIED) return { status: 'NOT_APPLIED' };
  if (
    row.commandType !== intent.commandType ||
    !Buffer.from(row.payloadHash).equals(intent.payloadHash)
  ) {
    throw new ApiException('OPERATION_ID_REUSED');
  }
  return storedOutcome(row);
}

function storedOutcome(row: StoredRow): Outcome {
  if (row.status === 'APPLIED' && row.outcomeCode === APPLIED_CODE && row.resultRef !== null) {
    return { status: 'APPLIED', resultRef: row.resultRef };
  }
  if (row.status === RECORDED_CODE && row.outcomeCode === RECORDED_CODE && row.resultRef !== null) {
    return { status: 'DISPUTE_RECORDED', resultRef: row.resultRef };
  }
  if (row.status === 'REJECTED' && row.outcomeCode !== null) {
    const code = errorCodeSchema.parse(row.outcomeCode);
    const field = row.resultRef?.field;
    return typeof field === 'string'
      ? { status: 'REJECTED', code, field }
      : { status: 'REJECTED', code };
  }
  throw new Error('The stored receipt holds no outcome a command can answer.');
}

/**
 * What the receipt's `result_ref` stores: an applied or recorded outcome's IDs (lowercase UUIDs) and
 * versions (non-negative integers), or a refusal's field path. Anything else is a bug of the
 * command and throws, so no text reaches a receipt (System Design §4.8.4).
 */
function storedResultRef(outcome: Outcome): string | null {
  if (outcome.status === 'REJECTED') {
    if (outcome.field === undefined) return null;
    if (!FIELD_PATH.test(outcome.field)) throw new Error('A refusal names an invalid field path.');
    return JSON.stringify({ field: outcome.field });
  }
  for (const value of Object.values(outcome.resultRef)) {
    const valid =
      typeof value === 'string' ? UUID.test(value) : Number.isSafeInteger(value) && value >= 0;
    if (!valid) throw new Error('A result reference holds a value that is not an ID or a version.');
  }
  return JSON.stringify(outcome.resultRef);
}

/** Stores the outcome of the provisional row; throws if that row is not there. */
async function completeReceipt(
  tx: Prisma.TransactionClient,
  operationId: string,
  outcome: Outcome,
): Promise<void> {
  const code =
    outcome.status === 'APPLIED'
      ? APPLIED_CODE
      : outcome.status === 'DISPUTE_RECORDED'
        ? RECORDED_CODE
        : outcome.code;
  const resultRef = storedResultRef(outcome);
  const updated = await tx.$executeRaw`
    UPDATE operation_receipts
       SET status = ${outcome.status}::operation_status, outcome_code = ${code},
           result_ref = ${resultRef}::jsonb
     WHERE id = ${operationId}::uuid AND outcome_code IS NULL`;
  if (updated !== 1) throw new Error('No provisional receipt to complete.');
}

/**
 * The answer of a command, after COMMIT: the result reference of an applied or recorded outcome
 * (the caller tells them apart by the outcome's status), or the error envelope of a rejected one,
 * the first time and for every duplicate alike; for a fenced ID, OPERATION_NOT_APPLIED.
 */
export function answerOutcome(outcome: StoredOutcome): ResultRef {
  if (outcome.status === 'REJECTED') throw new ApiException(outcome.code, outcome.field ?? null);
  if (outcome.status === 'NOT_APPLIED') throw new ApiException('OPERATION_NOT_APPLIED');
  return outcome.resultRef;
}

interface ReceiptRow {
  readonly operationId: string;
  readonly actorUserId: string;
  readonly status: OperationStatus;
  readonly outcomeCode: string | null;
  readonly resultRef: ResultRef | null;
  readonly cardId: string | null;
  readonly registeredAt: Date;
}

/**
 * Reconciliation (System Design §4.8.4) of `operationId` for `actorUserId`: the stored receipt,
 * or a NOT_APPLIED tombstone inserted now. The insert waits for an in-flight transaction that
 * holds the ID: if it commits, its receipt is answered; if it aborts, the tombstone commits and
 * no command can ever commit that ID. It takes no row lock, so it cannot join a lock cycle.
 *
 * There is no horizon here: an answer that wrote nothing would not fence the ID, and a command
 * issued with it could still commit later, once inside the horizon or while already in flight.
 * A receipt of another actor answers NOT_FOUND. `resultRef` is shown only while the receipt's
 * card exists and the actor may still read its workspace (System Design §4.3); status and outcome
 * code always are.
 */
export async function reconcileReceipt(
  db: PolicyDb,
  operationId: string,
  actorUserId: string,
): Promise<OperationReceipt> {
  const columns = Prisma.sql`id AS "operationId", actor_user_id AS "actorUserId",
    status::text AS status, outcome_code AS "outcomeCode", result_ref AS "resultRef",
    card_id AS "cardId", created_at AS "registeredAt"`;
  const inserted = await db.$queryRaw<ReceiptRow[]>`
    INSERT INTO operation_receipts (id, actor_user_id, command_type, payload_hash,
                                    status, outcome_code)
    VALUES (${operationId}::uuid, ${actorUserId}::uuid, ${RECONCILE_COMMAND_TYPE},
            ${Buffer.alloc(0)}, ${NOT_APPLIED}::operation_status, ${NOT_APPLIED})
    ON CONFLICT (id) DO NOTHING
    RETURNING ${columns}`;
  // A new statement: at READ COMMITTED it sees the row the conflicting transaction committed.
  const row =
    inserted[0] ??
    (
      await db.$queryRaw<ReceiptRow[]>`
        SELECT ${columns} FROM operation_receipts WHERE id = ${operationId}::uuid`
    )[0];
  if (row === undefined) throw new Error('The conflicting receipt was not read back.');
  if (row.actorUserId !== actorUserId) throw new ApiException('NOT_FOUND');
  if (row.outcomeCode === null) throw new Error('The stored receipt holds no outcome code.');
  return {
    operationId: row.operationId,
    status: row.status,
    outcomeCode: row.outcomeCode,
    resultRef: await visibleResultRef(db, row),
    registeredAt: row.registeredAt.toISOString(),
  };
}

/**
 * An applied or recorded receipt's `resultRef` if its card exists and the actor may read its
 * workspace; else null. A refusal's field path is not a result.
 */
async function visibleResultRef(db: PolicyDb, row: ReceiptRow): Promise<ResultRef | null> {
  if (
    (row.status !== 'APPLIED' && row.status !== RECORDED_CODE) ||
    row.resultRef === null ||
    row.cardId === null
  ) {
    return null;
  }
  const [workspace] = await db.$queryRaw<WorkspaceRef[]>`
    SELECT w.id, w.organization_id AS "organizationId", w.name, w.status::text AS status
      FROM cards c JOIN workspaces w ON w.id = c.workspace_id
     WHERE c.id = ${row.cardId}::uuid`;
  if (workspace === undefined) return null;
  try {
    await requireWorkspaceMember(db, workspace, row.actorUserId);
  } catch (error: unknown) {
    if (error instanceof ApiException) return null;
    throw error;
  }
  return row.resultRef;
}
