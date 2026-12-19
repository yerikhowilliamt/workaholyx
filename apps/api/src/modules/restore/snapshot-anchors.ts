import { runInTransaction } from '../../common/database/transaction';
import type { PrismaClient } from '../../generated/prisma/client';
import { DISPUTE_WINDOW_HOURS } from '../cards/card-changes';
import { enqueueJob, finalizeChangeWindowJob } from '../jobs/job-queue';

// Step 7 of the restore reconciliation (System Design §5.4.4 step 7, §4.8.1, V-16): every change
// whose anchor is still unverified gets `dispute_closes_at = max(dispute_closes_at, snapshot
// finish + 168 hours)` and a verified anchor, before the worker runs again. After a logical
// restore a row's `xmin` is the restore's transaction, so its commit time is not the change's; the
// snapshot's finish time is no earlier than any commit the dump holds, so the window is never
// shorter than seven days. A change with no window (a resolution) is left alone. As the anchor job
// does, each verified change gets its FINALIZE_CHANGE_WINDOW job; the anchor jobs the dump still
// holds then find their change verified and change nothing.

/** Verifies every unverified anchor with the snapshot-time rule; returns how many. */
export function applySnapshotRule(prisma: PrismaClient, snapshotFinishedAt: Date): Promise<number> {
  return runInTransaction(
    prisma,
    async ({ tx, lockRows }) => {
      const cards = await tx.$queryRaw<{ cardId: string; boardId: string }[]>`
        SELECT DISTINCT c.id AS "cardId", c.board_id AS "boardId"
          FROM card_changes ch JOIN cards c ON c.id = ch.card_id
         WHERE NOT ch.anchor_verified AND ch.dispute_closes_at IS NOT NULL`;
      if (cards.length === 0) return 0;
      const cardIds = cards.map((card) => card.cardId);
      // The anchor job's chain, all IDs of a level in one request.
      await lockRows('board', 'boards', [...new Set(cards.map((card) => card.boardId))], 'UPDATE');
      await lockRows('card', 'cards', cardIds, 'UPDATE');
      const anchored = await tx.$queryRaw<{ id: string; cardId: string; closesAt: Date }[]>`
        UPDATE card_changes
           SET dispute_closes_at = GREATEST(dispute_closes_at,
                 ${snapshotFinishedAt}::timestamptz
                 + make_interval(hours => ${DISPUTE_WINDOW_HOURS}::integer)),
               anchor_verified = true
         WHERE card_id = ANY(${cardIds}::uuid[]) AND NOT anchor_verified
           AND dispute_closes_at IS NOT NULL
        RETURNING id, card_id AS "cardId", dispute_closes_at AS "closesAt"`;
      for (const change of anchored) {
        await enqueueJob(tx, finalizeChangeWindowJob(change.id, change.cardId, change.closesAt));
      }
      return anchored.length;
    },
    { label: 'restore.anchors' },
  );
}
