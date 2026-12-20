import type { DisputeEvidenceItem, InvalidateSignal } from '@workaholyx/contracts';
import type { TransactionContext } from '../../common/database/transaction';
import { ApiException } from '../../common/http/exception.filter';
import { uuidv7 } from '../../common/ids/uuidv7';
import { Prisma } from '../../generated/prisma/client';
import { effectiveMembers } from '../cards/card-policy';
import type { ConflictFound } from '../cards/card-staleness';
import { recordNotifications } from '../notifications/notification-writer';
import type { Outcome, ResultRef } from '../operations/receipts';
import type { PolicyDb, WorkspaceRef } from '../organizations/access';
import { boardSignals, notifiedSignals } from '../realtime/realtime-publisher';

// The case intake (System Design §4.4, §4.5, §4.8.2 step 4): a command that conflicts with a change
// that can still be disputed becomes an objection of the card's case, in the command's own
// transaction and receipt, so a failure leaves no case, no objection and no receipt. A command
// calls it from the branch of `executeOnce` that found a ConflictFound:
//
//   const outcome = await outcomeOf(() => checks(), (found) =>
//     registerConflict(context, (signals) => this.commands.signalAfterCommit(context, signals), {
//       cardId, boardId, workspace, actorUserId: userId, command: 'card.approve',
//       body: input, cardVersion: card.version, found,
//     }));
//
// A manual dispute (FR-36) is not a conflict: `registerManualDispute` joins or opens the same case
// with a `MANUAL_OBJECTION` that carries a reason and the evidence.
//
// The card and its board are already locked FOR UPDATE by the command's chain, so nobody else
// opens a case for the card meanwhile; the partial unique index of ERD §5.2 is the backstop.
//
// A command whose chain holds the board FOR SHARE (comment edit and delete, upload finalization,
// attachment removal) cannot take it FOR UPDATE later in the same transaction (System Design
// §4.8.3). It runs through `withObjectionChain`, passes the `board` its attempt holds in
// `ConflictInput`, and a conflict found under SHARE rolls the attempt back and runs it again with
// the board FOR UPDATE, which classifies the command again from the start.

/** The mode of the board lock an attempt of a command holds. */
export type BoardLock = 'SHARE' | 'UPDATE';

/**
 * Thrown by `registerConflict` before it writes anything when its attempt holds the board FOR
 * SHARE; `withObjectionChain` answers it with the second attempt. It is not an ApiException, so a
 * command's refusal handling lets it pass and its transaction rolls back.
 */
export class NeedsObjectionChain extends Error {
  override readonly name = 'NeedsObjectionChain';
  constructor() {
    super('The command must be recorded as an objection under the board FOR UPDATE.');
  }
}

/**
 * Runs `attempt` with the board FOR SHARE, the lock of the command's normal chain, and once more
 * with the board FOR UPDATE when the first attempt found a conflict to record. The first attempt's
 * transaction is gone by then, receipt included, so the second registers one receipt and one
 * objection, from changes read again (a change committed between them is classified in the second).
 */
export async function withObjectionChain<T>(attempt: (board: BoardLock) => Promise<T>): Promise<T> {
  try {
    return await attempt('SHARE');
  } catch (error: unknown) {
    if (!(error instanceof NeedsObjectionChain)) throw error;
    return attempt('UPDATE');
  }
}

/** What a conflicting command hands the intake. */
export interface ConflictInput {
  readonly cardId: string;
  readonly boardId: string;
  readonly workspace: WorkspaceRef;
  readonly actorUserId: string;
  /** The command type, for example `card.approve`; stored in the proposal. */
  readonly command: string;
  /** The parsed body: its `contextRef` is the observed context, the rest the typed proposal. */
  readonly body: Readonly<Record<string, unknown> & { contextRef: string }>;
  /** The card's current version, which the command leaves unchanged. */
  readonly cardVersion: number;
  readonly found: ConflictFound;
  /**
   * The IDs the command's own answer names, which the recorded answer repeats: default the card
   * and its version; a comment command names its comment and the version it leaves as it was.
   */
  readonly answer?: ResultRef;
  /** The board lock the attempt holds; default FOR UPDATE, the chain of every card command. */
  readonly board?: BoardLock;
}

/**
 * The typed payload of the competing command: its type and its body without the operation ID and
 * the context, which have their own columns. A lone UTF-16 surrogate becomes U+FFFD, as the
 * database stores it elsewhere: jsonb refuses it.
 */
function proposalOf(command: string, body: ConflictInput['body']): string {
  const fields = Object.fromEntries(
    Object.entries(body).filter(([key]) => key !== 'operationId' && key !== 'contextRef'),
  );
  return JSON.stringify({ command, ...fields }, (_key, value: unknown) =>
    typeof value === 'string' ? value.toWellFormed() : value,
  );
}

/**
 * The card's open case, or a new one of `origin`, and whether it is new: the one place that writes
 * the rule of at most one open case per card (ERD §5.2, which backs it up). A new case advances
 * `boardRevision`, since an open case is summary-visible; joining one advances its `caseRevision`,
 * which stales previews. The card and its board are already locked FOR UPDATE by the caller's chain.
 */
async function openOrJoinCase(
  { tx, lockRows }: TransactionContext,
  input: {
    readonly cardId: string;
    readonly boardId: string;
    readonly origin: 'AUTOMATIC_CONFLICT' | 'MANUAL';
    readonly at: Prisma.Sql;
  },
): Promise<{ readonly caseId: string; readonly opened: boolean }> {
  const { cardId, boardId, origin, at } = input;
  const [open] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM dispute_cases WHERE card_id = ${cardId}::uuid AND status = 'OPEN'`;
  if (open !== undefined) {
    await lockRows('entity', 'dispute_cases', [open.id], 'UPDATE');
    await tx.$executeRaw`
      UPDATE dispute_cases SET case_revision = case_revision + 1 WHERE id = ${open.id}::uuid`;
    return { caseId: open.id, opened: false };
  }
  const caseId = uuidv7();
  await tx.$executeRaw`
    INSERT INTO dispute_cases (id, card_id, origin, status, created_at)
    VALUES (${caseId}::uuid, ${cardId}::uuid, ${origin}::dispute_origin, 'OPEN', ${at})`;
  await tx.$executeRaw`
    UPDATE boards SET board_revision = board_revision + 1 WHERE id = ${boardId}::uuid`;
  return { caseId, opened: true };
}

/**
 * Puts the target change under the case. When it is the card's outcome, the summary's
 * `outcome.finality` becomes `UNDER_CASE`, so a joined case advances `boardRevision` (System Design
 * §4.8.3 "Board revision"); a new case has advanced it already, and the revision moves once.
 */
async function holdUnderCase(
  tx: TransactionContext['tx'],
  input: { readonly targetChangeId: string; readonly boardId: string; readonly opened: boolean },
): Promise<void> {
  const [held] = await tx.$queryRaw<{ outcome: boolean }[]>`
    UPDATE card_changes ch SET finality = 'UNDER_CASE'
      FROM cards c
     WHERE ch.id = ${input.targetChangeId}::uuid AND ch.finality = 'OPEN' AND c.id = ch.card_id
    RETURNING COALESCE(c.outcome_change_id = ch.id, false) AS outcome`;
  if (!input.opened && held?.outcome === true) {
    await tx.$executeRaw`
      UPDATE boards SET board_revision = board_revision + 1 WHERE id = ${input.boardId}::uuid`;
  }
}

/**
 * The workspace's active owners, the people every case notification of FR-25 goes to; the
 * actor is left out by the writer.
 */
async function activeOwners(tx: TransactionContext['tx'], workspaceId: string): Promise<string[]> {
  const members = await effectiveMembers(tx, workspaceId);
  return [...members].filter(([, member]) => member.role === 'OWNER').map(([id]) => id);
}

/**
 * Registers the conflicting command as a `CONFLICT_PROPOSAL` objection against the target change,
 * in the card's open case or in a new `AUTOMATIC_CONFLICT` one, and returns the outcome to store:
 * DISPUTE_RECORDED with the command's own IDs (the card and its unchanged version), the case and
 * the objection.
 *
 * Writes, in the command's transaction: the case (a new one advances `boardRevision`, since an
 * open case is summary-visible; joining one advances its `caseRevision`, which stales previews),
 * the objection at the time the window was judged, the target's finality `UNDER_CASE` (which
 * advances `boardRevision` when a joined case takes the card's outcome), and the
 * notifications `CONFLICT_WARNING` to the target change's actor and `CONFLICT_DETECTED` to every
 * active Workspace Owner, never the proposer. Registers the signals for after COMMIT.
 */
export async function registerConflict(
  context: TransactionContext,
  signal: (signals: readonly InvalidateSignal[]) => void,
  input: ConflictInput,
): Promise<Outcome> {
  const { tx } = context;
  const { cardId, boardId, workspace, found } = input;
  await requireNotBeingDeleted(tx, cardId);
  if (input.board === 'SHARE') throw new NeedsObjectionChain();
  const at = Prisma.sql`${found.registeredAt}::timestamptz`;

  const { caseId, opened } = await openOrJoinCase(context, {
    cardId,
    boardId,
    origin: 'AUTOMATIC_CONFLICT',
    at,
  });

  const objectionId = uuidv7();
  await tx.$executeRaw`
    INSERT INTO dispute_objections (id, case_id, kind, target_change_id, submitted_by_user_id,
                                    registered_at, proposed_command, observed_context_ref,
                                    status, created_at)
    VALUES (${objectionId}::uuid, ${caseId}::uuid, 'CONFLICT_PROPOSAL', ${found.target.id}::uuid,
            ${input.actorUserId}::uuid, ${at},
            ${proposalOf(input.command, input.body)}::jsonb, ${input.body.contextRef},
            'ACCEPTED', ${at})`;
  await holdUnderCase(tx, { targetChangeId: found.target.id, boardId, opened });

  const event = {
    cardId,
    cardChangeId: null,
    actorUserId: input.actorUserId,
    disputeCaseId: caseId,
    dedupeSource: objectionId,
    at,
  };
  const owners = await activeOwners(tx, workspace.id);
  const told = new Set([
    ...(await recordNotifications(tx, {
      ...event,
      eventType: 'CONFLICT_WARNING',
      recipientUserIds: [found.target.actorUserId],
    })),
    ...(await recordNotifications(tx, {
      ...event,
      eventType: 'CONFLICT_DETECTED',
      recipientUserIds: owners,
    })),
  ]);
  signal([
    ...(await boardSignals(tx, boardId, cardId)),
    ...(await notifiedSignals(tx, workspace, [...told])),
  ]);
  return {
    status: 'DISPUTE_RECORDED',
    resultRef: {
      ...(input.answer ?? { cardId, version: input.cardVersion }),
      caseId,
      objectionId,
    },
  };
}

/** What a manual dispute hands the intake, after the service has judged it timely and valid. */
export interface ManualDisputeInput {
  readonly cardId: string;
  readonly boardId: string;
  readonly workspace: WorkspaceRef;
  readonly actorUserId: string;
  readonly targetChangeId: string;
  /** The registration time, `clock_timestamp()` sampled once under the card's lock. */
  readonly registeredAt: string;
  readonly reason: string;
  readonly expectedOutcome: string;
  /** Already checked to belong to the card. */
  readonly evidence: readonly DisputeEvidenceItem[];
  /** The card's current version, which a dispute leaves unchanged. */
  readonly cardVersion: number;
}

/**
 * Registers a manual dispute (FR-36) as a `MANUAL_OBJECTION` against its target change, in the
 * card's open case, whatever its origin, or in a new `MANUAL` one, with its evidence, and returns
 * the outcome to store: DISPUTE_RECORDED with the card, its unchanged version, the case and the
 * objection. The target's finality becomes `UNDER_CASE` (its own window is never extended, and
 * another change's is never touched, AC-37). Notifies `MANUAL_DISPUTE_SUBMITTED` to every active
 * Workspace Owner, never the submitter. Registers the signals for after COMMIT.
 */
export async function registerManualDispute(
  context: TransactionContext,
  signal: (signals: readonly InvalidateSignal[]) => void,
  input: ManualDisputeInput,
): Promise<Outcome> {
  const { tx } = context;
  const { cardId, boardId, workspace } = input;
  const at = Prisma.sql`${input.registeredAt}::timestamptz`;

  const { caseId, opened } = await openOrJoinCase(context, {
    cardId,
    boardId,
    origin: 'MANUAL',
    at,
  });

  const objectionId = uuidv7();
  await tx.$executeRaw`
    INSERT INTO dispute_objections (id, case_id, kind, target_change_id, submitted_by_user_id,
                                    registered_at, reason, expected_outcome, status, created_at)
    VALUES (${objectionId}::uuid, ${caseId}::uuid, 'MANUAL_OBJECTION', ${input.targetChangeId}::uuid,
            ${input.actorUserId}::uuid, ${at}, ${input.reason}, ${input.expectedOutcome},
            'ACCEPTED', ${at})`;
  for (const item of input.evidence) {
    await tx.$executeRaw`
      INSERT INTO dispute_evidence (id, objection_id, comment_version_id, attachment_id,
                                    card_change_id, created_at)
      VALUES (${uuidv7()}::uuid, ${objectionId}::uuid,
              ${'commentVersionId' in item ? item.commentVersionId : null}::uuid,
              ${'attachmentId' in item ? item.attachmentId : null}::uuid,
              ${'cardChangeId' in item ? item.cardChangeId : null}::uuid, ${at})`;
  }
  await holdUnderCase(tx, { targetChangeId: input.targetChangeId, boardId, opened });

  const told = await recordNotifications(tx, {
    eventType: 'MANUAL_DISPUTE_SUBMITTED',
    cardId,
    cardChangeId: null,
    actorUserId: input.actorUserId,
    disputeCaseId: caseId,
    dedupeSource: objectionId,
    recipientUserIds: await activeOwners(tx, workspace.id),
    at,
  });
  signal([
    ...(await boardSignals(tx, boardId, cardId)),
    ...(await notifiedSignals(tx, workspace, told)),
  ]);
  return {
    status: 'DISPUTE_RECORDED',
    resultRef: { cardId, version: input.cardVersion, caseId, objectionId },
  };
}

/** The card's active deletion request (FR-33): none, or the state it is in. */
async function deletionStateOf(
  db: PolicyDb,
  cardId: string,
): Promise<'PENDING' | 'PURGE_AUTHORIZED' | null> {
  const [row] = await db.$queryRaw<{ status: 'PENDING' | 'PURGE_AUTHORIZED' }[]>`
    SELECT status::text AS status FROM card_deletion_requests
     WHERE card_id = ${cardId}::uuid AND status IN ('PENDING', 'PURGE_AUTHORIZED')`;
  return row?.status ?? null;
}

/**
 * 409 CARD_BEING_DELETED once the card's purge is authorized (System Design §5.4.2 step 1): the
 * gate no command, comment or objection passes. Every card and comment command calls it after the
 * workspace and board checks, and a file finalization or removal right after the caller's
 * authority; always before the hold, the observed context and the classification, so a card
 * behind the gate gives that one answer whatever the caller saw; it is also the whole admission
 * check of the paths that stay open while a request is only pending (comments, manual disputes,
 * the recording of a conflict, claim and transfer). The card's row lock is held, which the
 * authorization takes too, so the answer cannot change before the command ends.
 */
export async function requireNotBeingDeleted(db: PolicyDb, cardId: string): Promise<void> {
  if ((await deletionStateOf(db, cardId)) === 'PURGE_AUTHORIZED') {
    throw new ApiException('CARD_BEING_DELETED');
  }
}

/**
 * The hold of a pending deletion (AC-39), after the purge authorization has been refused:
 * 409 CARD_DELETION_PENDING for a command that changes the card.
 */
async function requireNoDeletionHold(db: PolicyDb, cardId: string): Promise<void> {
  if ((await deletionStateOf(db, cardId)) === 'PENDING') {
    throw new ApiException('CARD_DELETION_PENDING');
  }
}

/**
 * The admission check of a card: one function, called by every command that changes it, so a
 * later rule joins here and not in each caller. In this order: 409 CARD_BEING_DELETED once the
 * purge is authorized, 409 CARD_UNDER_CASE while the card has an open case, 409
 * CARD_DELETION_PENDING while its deletion request waits. The card's row lock is held, so the
 * answer cannot change before the command ends.
 */
export async function requireAdmitted(db: PolicyDb, cardId: string): Promise<void> {
  await requireNotBeingDeleted(db, cardId);
  const open = await db.$queryRaw<{ id: string }[]>`
    SELECT id FROM dispute_cases WHERE card_id = ${cardId}::uuid AND status = 'OPEN'`;
  if (open.length > 0) throw new ApiException('CARD_UNDER_CASE');
  await requireNoDeletionHold(db, cardId);
}

/**
 * The admission check of the one command a case allows, the handler's repair of an invalid
 * assignment (FR-37, AC-38): with no open case it admits (null); with one it admits only the case's
 * handler and returns the case ID, so the repair is recorded against it; anyone else answers 403
 * NOT_CASE_HANDLER, also while nobody handles the case. A repair is a change to the card, so a
 * pending deletion holds it and a purge authorization refuses it, as for `requireAdmitted`. The
 * card's row lock is held, as for `requireAdmitted`.
 */
export async function requireAdmittedOrHandlerRepair(
  db: PolicyDb,
  cardId: string,
  userId: string,
): Promise<string | null> {
  await requireNotBeingDeleted(db, cardId);
  const [open] = await db.$queryRaw<{ id: string; handlerUserId: string | null }[]>`
    SELECT id, handler_user_id AS "handlerUserId" FROM dispute_cases
     WHERE card_id = ${cardId}::uuid AND status = 'OPEN'`;
  if (open !== undefined && open.handlerUserId !== userId)
    throw new ApiException('NOT_CASE_HANDLER');
  await requireNoDeletionHold(db, cardId);
  return open?.id ?? null;
}
