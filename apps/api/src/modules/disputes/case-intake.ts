import type { InvalidateSignal } from '@workaholyx/contracts';
import type { TransactionContext } from '../../common/database/transaction';
import { ApiException } from '../../common/http/exception.filter';
import { uuidv7 } from '../../common/ids/uuidv7';
import { Prisma } from '../../generated/prisma/client';
import { effectiveMembers } from '../cards/card-policy';
import type { ConflictFound } from '../cards/card-staleness';
import { recordNotifications } from '../notifications/notification-writer';
import type { Outcome } from '../operations/receipts';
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
// The card and its board are already locked FOR UPDATE by the command's chain, so nobody else
// opens a case for the card meanwhile; the partial unique index of ERD §5.2 is the backstop.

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
 * Registers the conflicting command as a `CONFLICT_PROPOSAL` objection against the target change,
 * in the card's open case or in a new `AUTOMATIC_CONFLICT` one, and returns the outcome to store:
 * DISPUTE_RECORDED with the card, its unchanged version, the case and the objection.
 *
 * Writes, in the command's transaction: the case (a new one advances `boardRevision`, since an
 * open case is summary-visible; joining one advances its `caseRevision`, which stales previews),
 * the objection at the time the window was judged, the target's finality `UNDER_CASE`, and the
 * notifications `CONFLICT_WARNING` to the target change's actor and `CONFLICT_DETECTED` to every
 * active Workspace Owner, never the proposer. Registers the signals for after COMMIT.
 */
export async function registerConflict(
  context: TransactionContext,
  signal: (signals: readonly InvalidateSignal[]) => void,
  input: ConflictInput,
): Promise<Outcome> {
  const { tx, lockRows } = context;
  const { cardId, boardId, workspace, found } = input;
  const at = Prisma.sql`${found.registeredAt}::timestamptz`;

  const [open] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM dispute_cases WHERE card_id = ${cardId}::uuid AND status = 'OPEN'`;
  let caseId: string;
  if (open === undefined) {
    caseId = uuidv7();
    await tx.$executeRaw`
      INSERT INTO dispute_cases (id, card_id, origin, status, created_at)
      VALUES (${caseId}::uuid, ${cardId}::uuid, 'AUTOMATIC_CONFLICT', 'OPEN', ${at})`;
    await tx.$executeRaw`
      UPDATE boards SET board_revision = board_revision + 1 WHERE id = ${boardId}::uuid`;
  } else {
    caseId = open.id;
    await lockRows('entity', 'dispute_cases', [caseId], 'UPDATE');
    await tx.$executeRaw`
      UPDATE dispute_cases SET case_revision = case_revision + 1 WHERE id = ${caseId}::uuid`;
  }

  const objectionId = uuidv7();
  await tx.$executeRaw`
    INSERT INTO dispute_objections (id, case_id, kind, target_change_id, submitted_by_user_id,
                                    registered_at, proposed_command, observed_context_ref,
                                    status, created_at)
    VALUES (${objectionId}::uuid, ${caseId}::uuid, 'CONFLICT_PROPOSAL', ${found.target.id}::uuid,
            ${input.actorUserId}::uuid, ${at},
            ${proposalOf(input.command, input.body)}::jsonb, ${input.body.contextRef},
            'ACCEPTED', ${at})`;
  await tx.$executeRaw`
    UPDATE card_changes SET finality = 'UNDER_CASE'
     WHERE id = ${found.target.id}::uuid AND finality = 'OPEN'`;

  const event = {
    cardId,
    cardChangeId: found.target.id,
    actorUserId: input.actorUserId,
    disputeCaseId: caseId,
    dedupeSource: objectionId,
    at,
  };
  const members = await effectiveMembers(tx, workspace.id);
  const owners = [...members].filter(([, member]) => member.role === 'OWNER').map(([id]) => id);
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
    resultRef: { cardId, version: input.cardVersion, caseId, objectionId },
  };
}

/**
 * The admission check of a card: one function, called by every command that changes it, so a
 * later rule (a pending deletion, a purge authorization) joins here and not in each caller. Today:
 * 409 CARD_UNDER_CASE while the card has an open case. The card's row lock is held, so the answer
 * cannot change before the command ends.
 */
export async function requireAdmitted(db: PolicyDb, cardId: string): Promise<void> {
  const open = await db.$queryRaw<{ id: string }[]>`
    SELECT id FROM dispute_cases WHERE card_id = ${cardId}::uuid AND status = 'OPEN'`;
  if (open.length > 0) throw new ApiException('CARD_UNDER_CASE');
}
