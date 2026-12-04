// Card history rows (ERD §2.3) and their dispute window anchor (System Design §4.8.1, ADR-0005).
// A change is written with a provisional time; once the receipt holds its outcome, the command's
// last statement anchors every change of the transaction:
//
//   const changeIds: string[] = [];
//   const outcome = await executeOnce(tx, intent, async () => {
//     ... changeIds.push(await recordCreatedChange(tx, { ... })) ...
//   });
//   await anchorChanges(tx, intent.operationId, changeIds, graceSeconds);  // the last statement
//
// Every change gets its VERIFY_CHANGE_ANCHOR job in the same transaction. Its handler belongs to
// the dispute module; until it exists the jobs stay PENDING.
import { uuidv7 } from '../../common/ids/uuidv7';
import type { Prisma } from '../../generated/prisma/client';
import { enqueueJob } from '../jobs/job-queue';

/** The seven-day dispute window as exactly 168 elapsed hours (System Design §4.4). */
const DISPUTE_WINDOW_HOURS = 168;

/** How often anchor verification may run before it is DEAD, as SEND_EMAIL. */
export const VERIFY_CHANGE_ANCHOR_MAX_ATTEMPTS = 8;

export interface CreatedChange {
  readonly cardId: string;
  readonly actorUserId: string;
  readonly assigneeUserId: string;
  readonly reviewerUserId: string | null;
  /** The write time, read after the last lock; replaced by the anchor. */
  readonly at: Prisma.Sql;
}

/**
 * Records the card's CREATED change (sequence 1, version 0 to 0) with one INITIAL assignment row
 * per assigned role, and enqueues its anchor job. Returns the change ID.
 */
export async function recordCreatedChange(
  tx: Prisma.TransactionClient,
  change: CreatedChange,
): Promise<string> {
  const changeId = uuidv7();
  await tx.$executeRaw`
    INSERT INTO card_changes (id, card_id, sequence, change_type, actor_user_id,
                              base_card_version, resulting_card_version, persisted_at,
                              dispute_closes_at, finality, created_at)
    VALUES (${changeId}::uuid, ${change.cardId}::uuid, 1, 'CREATED', ${change.actorUserId}::uuid,
            0, 0, ${change.at}, ${change.at}, 'OPEN', ${change.at})`;
  await tx.$executeRaw`
    INSERT INTO card_assignment_changes (change_id, role, previous_user_id, new_user_id, reason,
                                         created_at)
    SELECT ${changeId}::uuid, role::assignment_role, NULL, user_id, 'INITIAL', ${change.at}
      FROM (VALUES ('ASSIGNEE', ${change.assigneeUserId}::uuid),
                   ('REVIEWER', ${change.reviewerUserId}::uuid)) AS assigned (role, user_id)
     WHERE user_id IS NOT NULL`;
  await enqueueJob(tx, {
    type: 'VERIFY_CHANGE_ANCHOR',
    payload: { changeId, cardId: change.cardId },
    idempotencyKey: `VERIFY_CHANGE_ANCHOR:${changeId}`,
    maxAttempts: VERIFY_CHANGE_ANCHOR_MAX_ATTEMPTS,
  });
  return changeId;
}

/**
 * The provisional anchor of System Design §4.8.1: `persisted_at = t` and `dispute_closes_at = t +
 * 168 hours + grace`, with one `t = clock_timestamp()`. Call it as the transaction's last
 * statement, after executeOnce: it joins the receipt of `operationId` and updates nothing until
 * that receipt holds its outcome, so it cannot run before the receipt is completed; it then
 * throws, as it does when any change is missing.
 */
export async function anchorChanges(
  tx: Prisma.TransactionClient,
  operationId: string,
  changeIds: readonly string[],
  graceSeconds: number,
): Promise<void> {
  if (changeIds.length === 0) return;
  const anchored = await tx.$executeRaw`
    UPDATE card_changes c
       SET persisted_at = t.at,
           dispute_closes_at = t.at + make_interval(hours => ${DISPUTE_WINDOW_HOURS}::integer,
                                                    secs => ${graceSeconds}::integer)
      FROM (SELECT clock_timestamp() AS at) t, operation_receipts r
     WHERE c.id = ANY(${changeIds}::uuid[])
       AND r.id = ${operationId}::uuid AND r.outcome_code IS NOT NULL`;
  if (anchored !== changeIds.length) {
    throw new Error('The changes were not anchored after the completed receipt.');
  }
}
