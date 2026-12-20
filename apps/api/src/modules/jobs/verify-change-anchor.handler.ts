import { runInTransaction } from '../../common/database/transaction';
import { Prisma, type PrismaClient } from '../../generated/prisma/client';
import { DISPUTE_WINDOW_HOURS } from '../cards/card-changes';
import { enqueueJob, finalizeChangeWindowJob } from './job-queue';
import type { JobHandler } from './job-runner';

// The VERIFY_CHANGE_ANCHOR job (System Design 4.8.1, step 2; V-16). A change is written with a
// provisional deadline sampled before its COMMIT. This job reads the commit time PostgreSQL
// recorded (track_commit_timestamp) and sets `dispute_closes_at = max(dispute_closes_at, commit +
// 168 hours)`, so the window is never shorter than seven days after the commit, and marks the
// anchor verified. It takes the same locks as a command (board, then card, FOR UPDATE), so it
// cannot interleave with a registration against the same change. A later deadline on the card's
// outcome or on its active deletion request moves a summary field (`finalAt`,
// `earliestDeletionAt`), so it advances `boardRevision` (System Design 4.8.3 "Board revision").

/** The handler's last_error code. `retry` runs the job again after the backoff. */
export const VERIFY_ANCHOR_CODE = Object.freeze({
  /** dead: the payload is not exactly { changeId: <UUID>, cardId: <UUID> }. */
  PAYLOAD_INVALID: 'ANCHOR_PAYLOAD_INVALID',
  /** retry: PostgreSQL holds no commit time for the row (an old or frozen transaction). */
  COMMIT_TIME_MISSING: 'ANCHOR_COMMIT_TIME_MISSING',
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The change and card IDs of a change job, or undefined when the payload is anything else. */
export function parseChangePayload(
  payload: unknown,
): { readonly changeId: string; readonly cardId: string } | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const { changeId, cardId, ...rest } = payload as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return undefined;
  if (typeof changeId !== 'string' || !UUID.test(changeId)) return undefined;
  if (typeof cardId !== 'string' || !UUID.test(cardId)) return undefined;
  return { changeId, cardId };
}

interface AnchorRow {
  readonly anchorVerified: boolean;
  readonly closesAt: Date | null;
  readonly commitKnown: boolean;
  /** The verified deadline is later than the provisional one. */
  readonly extends: boolean | null;
  /** The change is the card's outcome or the change of its active deletion request. */
  readonly onSummary: boolean;
}

/**
 * Verifies the anchor of one change. A change or card that is gone, a change without a window
 * and a change already verified are successes with no effect, so a repeat never moves a deadline:
 * the row's xmin is the verifying transaction after the first run, and its commit time would
 * extend the window again.
 */
export function createVerifyChangeAnchorHandler(deps: {
  readonly prisma: PrismaClient;
  /**
   * The SQL that reads the commit time of the change row. Only a test replaces it, to meet a
   * database that holds no commit time for the row; the real one is the default.
   */
  readonly commitTime?: Prisma.Sql;
}): JobHandler {
  const commitTime = deps.commitTime ?? Prisma.sql`pg_xact_commit_timestamp(xmin)`;
  return async ({ payload }) => {
    const ids = parseChangePayload(payload);
    if (ids === undefined) return { outcome: 'dead', code: VERIFY_ANCHOR_CODE.PAYLOAD_INVALID };
    // A card never changes board, so the board is read before it is locked.
    const [card] = await deps.prisma.$queryRaw<{ boardId: string }[]>`
      SELECT board_id AS "boardId" FROM cards WHERE id = ${ids.cardId}::uuid`;
    if (card === undefined) return { outcome: 'succeeded' };

    return runInTransaction(
      deps.prisma,
      async ({ tx, lockRows }) => {
        await lockRows('board', 'boards', [card.boardId], 'UPDATE');
        await lockRows('card', 'cards', [ids.cardId], 'UPDATE');
        // Both flags are read under the card lock, which every writer of the change, the card's
        // outcome and its deletion request holds, so the UPDATE below sees the same row.
        const [row] = await tx.$queryRaw<AnchorRow[]>`
          SELECT anchor_verified AS "anchorVerified", dispute_closes_at AS "closesAt",
                 ${commitTime} IS NOT NULL AS "commitKnown",
                 ${commitTime} + make_interval(hours => ${DISPUTE_WINDOW_HOURS}::integer)
                   > dispute_closes_at AS "extends",
                 EXISTS (SELECT 1 FROM cards c
                          WHERE c.id = card_changes.card_id AND c.outcome_change_id = card_changes.id)
                   OR EXISTS (SELECT 1 FROM card_deletion_requests dr
                               WHERE dr.change_id = card_changes.id
                                 AND dr.status IN ('PENDING', 'PURGE_AUTHORIZED')) AS "onSummary"
            FROM card_changes
           WHERE id = ${ids.changeId}::uuid AND card_id = ${ids.cardId}::uuid`;
        if (row === undefined || row.anchorVerified || row.closesAt === null) {
          return { outcome: 'succeeded' } as const;
        }
        if (!row.commitKnown) {
          return { outcome: 'retry', code: VERIFY_ANCHOR_CODE.COMMIT_TIME_MISSING } as const;
        }
        // The commit time stays in SQL: a JavaScript date holds milliseconds, and a window
        // shortened by a microsecond would break "never shorter than seven days".
        // shortcut: the commit time is the last writer's, so a row updated again before this
        // job ran (a case opened on it) gets a window up to that update longer, never shorter;
        // keep the original commit time in a column if that ever matters.
        const [anchored] = await tx.$queryRaw<{ closesAt: Date }[]>`
          UPDATE card_changes
             SET dispute_closes_at = GREATEST(dispute_closes_at,
                   ${commitTime}
                   + make_interval(hours => ${DISPUTE_WINDOW_HOURS}::integer)),
                 anchor_verified = true
           WHERE id = ${ids.changeId}::uuid AND anchor_verified = false
          RETURNING dispute_closes_at AS "closesAt"`;
        if (anchored === undefined) return { outcome: 'succeeded' } as const;
        if (row.extends === true && row.onSummary) {
          await tx.$executeRaw`
            UPDATE boards SET board_revision = board_revision + 1 WHERE id = ${card.boardId}::uuid`;
        }
        await enqueueJob(tx, finalizeChangeWindowJob(ids.changeId, ids.cardId, anchored.closesAt));
        return { outcome: 'succeeded' } as const;
      },
      { label: 'job.VERIFY_CHANGE_ANCHOR' },
    );
  };
}
