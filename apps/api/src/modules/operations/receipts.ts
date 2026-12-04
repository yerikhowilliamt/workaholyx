import { createHash } from 'node:crypto';
import { type ErrorCode, errorCodeSchema } from '@workaholyx/contracts';
import type { ConfiguredValues } from '../../common/config/configured-values';
import type { Prisma } from '../../generated/prisma/client';
import { ApiException } from '../../common/http/exception.filter';
import { uuidv7Timestamp } from '../../common/ids/uuidv7';

// Operation receipts (System Design §4.3, §4.8.4; ERD §2.7): one operation ID gives exactly one
// outcome. A command checks the horizon before its transaction, then, inside it and after its
// whole lock chain, registers the receipt; inserted before the chain, two duplicates could
// deadlock (one holding the card row, the other the ID).
//
//   assertWithinHorizon(input.operationId, Date.now(), config.values.operationIds);
//   const intent = { ..., payloadHash: payloadHash('card.move', { cardId }, payload) };
//   const outcome = await runInTransaction(prisma, async ({ tx, lockRows }) => {
//     ... the lock chain ...
//     const stored = await registerReceipt(tx, intent);
//     if (stored !== null) return stored;          // a duplicate: the work does not run
//     ... a refusal is decided before the first write of the work ...
//     const result = { status: 'APPLIED', resultRef: { cardId, version } } as const;
//     await completeReceipt(tx, intent.operationId, result);
//     return result;
//   }, { label: 'card.move' });
//   return answerOutcome(outcome);                 // after COMMIT, so a refusal stays stored
//
// The insert waits on the primary key for an in-flight transaction with the same ID, then does
// nothing if that one committed. A failure before the transaction or a rollback stores nothing.

/** IDs and versions only, never card text (System Design §4.8.4). */
export type ResultRef = Readonly<Record<string, string | number>>;

/** An outcome a command stores and answers again for a duplicate. */
export type Outcome =
  | { readonly status: 'APPLIED'; readonly resultRef: ResultRef }
  | { readonly status: 'REJECTED'; readonly code: ErrorCode };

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

/** JSON with the keys of every object sorted, so key order never changes the text. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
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
 * Registers `intent`'s receipt in the caller's transaction, after its lock chain. Returns null
 * when the ID is new: the work runs and completeReceipt must store its outcome before COMMIT.
 * Returns the stored outcome when the ID is already registered by the same actor, command type
 * and payload. Throws OPERATION_ID_REUSED for any other actor, command type or payload.
 *
 * The new row holds a provisional value (APPLIED with no outcome code) until completeReceipt;
 * it is never committed, because every commit path completes it first and anything else rolls
 * the insert back. Should one escape, it can never read as a NOT_APPLIED tombstone.
 */
export async function registerReceipt(
  tx: Prisma.TransactionClient,
  intent: Intent,
): Promise<Outcome | null> {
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
  if (
    row.actorUserId !== intent.actorUserId ||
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
  if (row.status === 'REJECTED' && row.outcomeCode !== null) {
    return { status: 'REJECTED', code: errorCodeSchema.parse(row.outcomeCode) };
  }
  throw new Error('The stored receipt holds no outcome a command can answer.');
}

/**
 * Stores the outcome of a receipt registerReceipt just inserted, in the same transaction and
 * before COMMIT. Throws if that provisional row is not there.
 */
export async function completeReceipt(
  tx: Prisma.TransactionClient,
  operationId: string,
  outcome: Outcome,
): Promise<void> {
  const [code, resultRef] =
    outcome.status === 'APPLIED'
      ? [APPLIED_CODE, JSON.stringify(outcome.resultRef)]
      : [outcome.code, null];
  const updated = await tx.$executeRaw`
    UPDATE operation_receipts
       SET status = ${outcome.status}::operation_status, outcome_code = ${code},
           result_ref = ${resultRef}::jsonb
     WHERE id = ${operationId}::uuid AND outcome_code IS NULL`;
  if (updated !== 1) throw new Error('No provisional receipt to complete.');
}

/**
 * The answer of a command, after COMMIT: the result reference of an applied outcome, or the
 * error envelope of a rejected one, the first time and for every duplicate alike.
 */
export function answerOutcome(outcome: Outcome): ResultRef {
  if (outcome.status === 'REJECTED') throw new ApiException(outcome.code);
  return outcome.resultRef;
}
