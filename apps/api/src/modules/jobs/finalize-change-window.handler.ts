import { runInTransaction } from '../../common/database/transaction';
import type { Prisma, PrismaClient } from '../../generated/prisma/client';
import {
  cleanRetainedFileJob,
  enqueueJob,
  finalizeChangeWindowJob,
  purgeCardJob,
} from './job-queue';
import type { JobHandler } from './job-runner';
import { parseChangePayload } from './verify-change-anchor.handler';

// The FINALIZE_CHANGE_WINDOW job (System Design 4.4, 4.8.1, 5.4.3). It takes the command's lock
// chain below the workspace (board, then card, FOR UPDATE), so it waits for a registration in
// flight and then judges the change as that registration left it: an objection that committed
// first has made the change UNDER_CASE, and it is not closed behind it.

export const FINALIZE_CODE = Object.freeze({
  /** dead: the payload is not exactly { changeId: <UUID>, cardId: <UUID> }. */
  PAYLOAD_INVALID: 'FINALIZE_PAYLOAD_INVALID',
  /** retry: the change is not due and its next run could not be scheduled. */
  NOT_DUE: 'FINALIZE_NOT_DUE',
});

interface ChangeRow {
  readonly changeType: string;
  readonly finality: string;
  readonly anchorVerified: boolean;
  readonly closesAt: Date | null;
  readonly due: boolean;
  readonly isOutcome: boolean;
  readonly boardId: string;
}

/**
 * The purge authorization (System Design 5.4.2 step 1, FR-33): the deletion request of this final
 * change goes from `PENDING` to `PURGE_AUTHORIZED` and its `PURGE_CARD` job is queued, unless the
 * card has an open case (the finalization is run again when the case closes). From this commit on
 * every admitting command of the card is refused, so it cannot be undone. The caller holds the
 * board and the card FOR UPDATE; the board revision advances because the deletion shows in the
 * summary.
 */
async function authorizePurge(
  tx: Prisma.TransactionClient,
  ids: { readonly changeId: string; readonly cardId: string },
  boardId: string,
): Promise<void> {
  const authorized = await tx.$executeRaw`
    UPDATE card_deletion_requests r
       SET status = 'PURGE_AUTHORIZED', purge_authorized_at = clock_timestamp()
     WHERE r.change_id = ${ids.changeId}::uuid AND r.status = 'PENDING'
       AND NOT EXISTS (SELECT 1 FROM dispute_cases d
                        WHERE d.card_id = r.card_id AND d.status = 'OPEN')`;
  if (authorized === 0) return;
  await enqueueJob(tx, purgeCardJob(ids.cardId));
  await tx.$executeRaw`
    UPDATE boards SET board_revision = board_revision + 1 WHERE id = ${boardId}::uuid`;
}

/**
 * Finalizes one change. Only an `OPEN` change with a verified anchor and a window that has closed
 * becomes `FINAL`; anything else is a success with no effect (a case or a decision settles it
 * elsewhere, and an unverified anchor is finalized by the job its verification enqueues). A
 * change not yet due is scheduled again for its deadline. The board revision advances only when
 * the change is the card's outcome, the one finality the summary shows. A removed file whose
 * removal becomes final on a card with no open case gets its cleanup job. A deletion request that becomes final, or that is final already when the job runs
 * again, is authorized for purging.
 */
export function createFinalizeChangeWindowHandler(deps: {
  readonly prisma: PrismaClient;
}): JobHandler {
  return async ({ payload }) => {
    const ids = parseChangePayload(payload);
    if (ids === undefined) return { outcome: 'dead', code: FINALIZE_CODE.PAYLOAD_INVALID };
    // Read before the locks to know which chain to take: the ancestors of a card and the type of
    // a change never change.
    const [card] = await deps.prisma.$queryRaw<
      { boardId: string; workspaceId: string; organizationId: string; changeType: string | null }[]
    >`
      SELECT c.board_id AS "boardId", b.workspace_id AS "workspaceId",
             w.organization_id AS "organizationId",
             (SELECT ch.change_type::text FROM card_changes ch
               WHERE ch.id = ${ids.changeId}::uuid AND ch.card_id = c.id) AS "changeType"
        FROM cards c JOIN boards b ON b.id = c.board_id JOIN workspaces w ON w.id = b.workspace_id
       WHERE c.id = ${ids.cardId}::uuid`;
    if (card === undefined) return { outcome: 'succeeded' };

    return runInTransaction(
      deps.prisma,
      async ({ tx, lockRows }) => {
        if (card.changeType === 'DELETION_REQUESTED') {
          // System Design 4.8.3 "Purge authorization and final purge": the whole chain, so the
          // authorization waits for a governance change of the organization or the workspace.
          await lockRows('organization', 'organizations', [card.organizationId], 'SHARE');
          await lockRows('workspace', 'workspaces', [card.workspaceId], 'SHARE');
        }
        await lockRows('board', 'boards', [card.boardId], 'UPDATE');
        await lockRows('card', 'cards', [ids.cardId], 'UPDATE');
        // The clock is read after the locks: a wait for a registration must not make the
        // judgement older than the registration it waited for.
        const [change] = await tx.$queryRaw<ChangeRow[]>`
          SELECT ch.change_type::text AS "changeType", ch.finality::text AS finality,
                 ch.anchor_verified AS "anchorVerified", ch.dispute_closes_at AS "closesAt",
                 ch.dispute_closes_at <= clock_timestamp() AS due,
                 COALESCE(c.outcome_change_id = ch.id, false) AS "isOutcome", c.board_id AS "boardId"
            FROM card_changes ch JOIN cards c ON c.id = ch.card_id
           WHERE ch.id = ${ids.changeId}::uuid AND ch.card_id = ${ids.cardId}::uuid`;
        if (
          change?.changeType === 'DELETION_REQUESTED' &&
          (change.finality === 'FINAL' ||
            // A decision upheld the request (a request that is rejected is no longer PENDING):
            // it needs no finality of its own, but its window must have closed and be verified.
            (change.finality === 'RESOLVED' && change.anchorVerified && change.due))
        ) {
          // A run again, for example after a case closed: the authorization waited for it.
          await authorizePurge(tx, ids, change.boardId);
          return { outcome: 'succeeded' } as const;
        }
        if (change?.finality !== 'OPEN' || !change.anchorVerified || change.closesAt === null) {
          return { outcome: 'succeeded' } as const;
        }
        if (!change.due) {
          const next = await enqueueJob(
            tx,
            finalizeChangeWindowJob(ids.changeId, ids.cardId, change.closesAt),
          );
          return next.created
            ? ({ outcome: 'succeeded' } as const)
            : ({ outcome: 'retry', code: FINALIZE_CODE.NOT_DUE } as const);
        }
        await tx.$executeRaw`
          UPDATE card_changes SET finality = 'FINAL', finalized_at = clock_timestamp()
           WHERE id = ${ids.changeId}::uuid AND finality = 'OPEN'`;
        if (change.isOutcome) {
          await tx.$executeRaw`
            UPDATE boards SET board_revision = board_revision + 1
             WHERE id = ${change.boardId}::uuid`;
        }
        if (change.changeType === 'DELETION_REQUESTED') {
          await authorizePurge(tx, ids, change.boardId);
        }
        if (change.changeType === 'ATTACHMENT_REMOVED') {
          const [file] = await tx.$queryRaw<{ id: string }[]>`
            SELECT a.id FROM attachments a
             WHERE a.removed_change_id = ${ids.changeId}::uuid AND a.state = 'REMOVED'
               AND NOT EXISTS (SELECT 1 FROM dispute_cases d
                                WHERE d.card_id = a.card_id AND d.status = 'OPEN')`;
          if (file !== undefined) {
            await enqueueJob(tx, cleanRetainedFileJob(file.id, ids.cardId, ids.changeId));
          }
        }
        return { outcome: 'succeeded' } as const;
      },
      { label: 'job.FINALIZE_CHANGE_WINDOW' },
    );
  };
}
