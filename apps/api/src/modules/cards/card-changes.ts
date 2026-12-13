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
// the job runner (verify-change-anchor.handler.ts).
import type { AssignmentRole, CardStatus } from '@workaholyx/contracts';
import { uuidv7 } from '../../common/ids/uuidv7';
import type { Prisma, ReplacementReason } from '../../generated/prisma/client';
import { enqueueJob } from '../jobs/job-queue';

/** The seven-day dispute window as exactly 168 elapsed hours (System Design §4.4). */
export const DISPUTE_WINDOW_HOURS = 168;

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
  await enqueueAnchorJob(tx, changeId, change.cardId);
  return changeId;
}

/** A workflow transition (FR-16) or a cancellation (FR-32): its statuses and its text, if any. */
export interface TransitionChange {
  readonly cardId: string;
  readonly actorUserId: string;
  readonly changeType:
    | 'STARTED'
    | 'SUBMITTED'
    | 'COMPLETED'
    | 'REVIEW_STARTED'
    | 'REVISION_REQUESTED'
    | 'APPROVED'
    | 'CANCELLED';
  readonly fromStatus: CardStatus;
  readonly toStatus: CardStatus;
  /** Required by SUBMITTED and COMPLETED (FR-18), else null. */
  readonly workSummary: string | null;
  /** Required by REVISION_REQUESTED (FR-19) and CANCELLED (FR-32), else null. */
  readonly reason: string | null;
  /**
   * The version the command was based on (ERD §2.3): its `expectedVersion`, which is behind the
   * card's when step 3 of System Design §4.8.2 applied it.
   */
  readonly baseVersion: number;
  /** The card's version after the change: its current version plus one. */
  readonly resultingVersion: number;
  /** The write time, read after the last lock; replaced by the anchor. */
  readonly at: Prisma.Sql;
}

/**
 * Records a transition as the card's next change, with its text in the same row (FR-18, FR-19:
 * the text and the transition are recorded together), and enqueues its anchor job. The caller
 * holds the card row FOR UPDATE, which makes the next sequence its own. Returns the change ID.
 */
export async function recordTransitionChange(
  tx: Prisma.TransactionClient,
  change: TransitionChange,
): Promise<string> {
  const changeId = uuidv7();
  await tx.$executeRaw`
    INSERT INTO card_changes (id, card_id, sequence, change_type, actor_user_id, from_status,
                              to_status, work_summary, reason, base_card_version,
                              resulting_card_version, persisted_at, dispute_closes_at, finality,
                              created_at)
    SELECT ${changeId}::uuid, ${change.cardId}::uuid, MAX(sequence) + 1,
           ${change.changeType}::card_change_type, ${change.actorUserId}::uuid,
           ${change.fromStatus}::card_status, ${change.toStatus}::card_status,
           ${change.workSummary}, ${change.reason}, ${change.baseVersion},
           ${change.resultingVersion}, ${change.at}, ${change.at}, 'OPEN', ${change.at}
      FROM card_changes WHERE card_id = ${change.cardId}::uuid`;
  await enqueueAnchorJob(tx, changeId, change.cardId);
  return changeId;
}

/** One changed field of a metadata edit, as typed JSON scalars (ERD §2.3); null for none. */
export interface FieldValue {
  readonly field: 'TITLE' | 'DESCRIPTION' | 'DUE_AT' | 'PRIORITY';
  readonly before: string | null;
  readonly after: string | null;
}

/** A metadata edit (FR-15): the fields it changed, with their values before and after. */
export interface MetadataChange {
  readonly cardId: string;
  readonly actorUserId: string;
  readonly fields: readonly FieldValue[];
  /** The command's `expectedVersion` (ERD §2.3). */
  readonly baseVersion: number;
  /** The card's current version plus one. */
  readonly resultingVersion: number;
  /** The write time, read after the last lock; replaced by the anchor. */
  readonly at: Prisma.Sql;
}

/**
 * Records a METADATA_EDITED change as the card's next change, with one field row per changed
 * field (FR-15: previous values are preserved), and enqueues its anchor job. The caller holds the
 * card row FOR UPDATE. Returns the change ID.
 */
export async function recordMetadataChange(
  tx: Prisma.TransactionClient,
  change: MetadataChange,
): Promise<string> {
  const changeId = uuidv7();
  await tx.$executeRaw`
    INSERT INTO card_changes (id, card_id, sequence, change_type, actor_user_id,
                              base_card_version, resulting_card_version, persisted_at,
                              dispute_closes_at, finality, created_at)
    SELECT ${changeId}::uuid, ${change.cardId}::uuid, MAX(sequence) + 1, 'METADATA_EDITED',
           ${change.actorUserId}::uuid, ${change.baseVersion}, ${change.resultingVersion},
           ${change.at}, ${change.at}, 'OPEN', ${change.at}
      FROM card_changes WHERE card_id = ${change.cardId}::uuid`;
  // A JSON null becomes SQL NULL here: a cleared or an absent value is stored as no value.
  await tx.$executeRaw`
    INSERT INTO card_field_changes (change_id, field, before_value, after_value, created_at)
    SELECT ${changeId}::uuid, f.field::card_field, to_jsonb(f.before), to_jsonb(f.after),
           ${change.at}
      FROM jsonb_to_recordset(${JSON.stringify(change.fields)}::jsonb)
           AS f (field text, before text, after text)`;
  await enqueueAnchorJob(tx, changeId, change.cardId);
  return changeId;
}

/** A replacement (FR-20): the role, who held it, who takes it, and the derived reason. */
export interface ReplacementChange {
  readonly cardId: string;
  readonly actorUserId: string;
  readonly role: AssignmentRole;
  readonly previousUserId: string;
  readonly newUserId: string;
  readonly reason: Exclude<ReplacementReason, 'INITIAL'>;
  /** The command's `expectedVersion` (ERD §2.3). */
  readonly baseVersion: number;
  /** The card's current version plus one. */
  readonly resultingVersion: number;
  /** The open case a handler's repair was made during (FR-37); absent for an ordinary replacement. */
  readonly duringCaseId?: string;
  /** The write time, read after the last lock; replaced by the anchor. */
  readonly at: Prisma.Sql;
}

/**
 * Records an ASSIGNMENT_REPLACED change as the card's next change, with one assignment row for
 * the replaced role (FR-20: the replacement is recorded; the previous holder stays in history),
 * and enqueues its anchor job. The caller holds the card row FOR UPDATE. Returns the change ID.
 */
export async function recordReplacementChange(
  tx: Prisma.TransactionClient,
  change: ReplacementChange,
): Promise<string> {
  const changeId = uuidv7();
  await tx.$executeRaw`
    INSERT INTO card_changes (id, card_id, sequence, change_type, actor_user_id,
                              base_card_version, resulting_card_version, persisted_at,
                              dispute_closes_at, finality, created_at)
    SELECT ${changeId}::uuid, ${change.cardId}::uuid, MAX(sequence) + 1, 'ASSIGNMENT_REPLACED',
           ${change.actorUserId}::uuid, ${change.baseVersion}, ${change.resultingVersion},
           ${change.at}, ${change.at}, 'OPEN', ${change.at}
      FROM card_changes WHERE card_id = ${change.cardId}::uuid`;
  await tx.$executeRaw`
    INSERT INTO card_assignment_changes (change_id, role, previous_user_id, new_user_id, reason,
                                         during_case_id, created_at)
    VALUES (${changeId}::uuid, ${change.role}::assignment_role, ${change.previousUserId}::uuid,
            ${change.newUserId}::uuid, ${change.reason}::replacement_reason,
            ${change.duringCaseId ?? null}::uuid, ${change.at})`;
  await enqueueAnchorJob(tx, changeId, change.cardId);
  return changeId;
}

/** A deletion request (FR-33): the change that starts its window, and the request row it owns. */
export interface DeletionRequestChange {
  readonly cardId: string;
  readonly actorUserId: string;
  /** The command's `expectedVersion` (ERD §2.3). */
  readonly baseVersion: number;
  /** The card's current version plus one. */
  readonly resultingVersion: number;
  /** The write time, read after the last lock; replaced by the anchor. */
  readonly at: Prisma.Sql;
}

/**
 * Records a DELETION_REQUESTED change as the card's next change, with its `PENDING` request, and
 * enqueues its anchor job. The change moves no status (it shares the status element for
 * classification only), so it names no from and to status. The caller holds the card row FOR
 * UPDATE. Returns the change ID.
 */
export async function recordDeletionRequestChange(
  tx: Prisma.TransactionClient,
  change: DeletionRequestChange,
): Promise<string> {
  const changeId = uuidv7();
  await tx.$executeRaw`
    INSERT INTO card_changes (id, card_id, sequence, change_type, actor_user_id,
                              base_card_version, resulting_card_version, persisted_at,
                              dispute_closes_at, finality, created_at)
    SELECT ${changeId}::uuid, ${change.cardId}::uuid, MAX(sequence) + 1, 'DELETION_REQUESTED',
           ${change.actorUserId}::uuid, ${change.baseVersion}, ${change.resultingVersion},
           ${change.at}, ${change.at}, 'OPEN', ${change.at}
      FROM card_changes WHERE card_id = ${change.cardId}::uuid`;
  await tx.$executeRaw`
    INSERT INTO card_deletion_requests (id, card_id, change_id, status, created_at)
    VALUES (${uuidv7()}::uuid, ${change.cardId}::uuid, ${changeId}::uuid, 'PENDING', ${change.at})`;
  await enqueueAnchorJob(tx, changeId, change.cardId);
  return changeId;
}

/** The change's VERIFY_CHANGE_ANCHOR job, in the caller's transaction; one per change. */
export async function enqueueAnchorJob(
  tx: Prisma.TransactionClient,
  changeId: string,
  cardId: string,
): Promise<void> {
  await enqueueJob(tx, {
    type: 'VERIFY_CHANGE_ANCHOR',
    payload: { changeId, cardId },
    idempotencyKey: `VERIFY_CHANGE_ANCHOR:${changeId}`,
    maxAttempts: VERIFY_CHANGE_ANCHOR_MAX_ATTEMPTS,
  });
}

/**
 * The provisional anchor of System Design §4.8.1: `persisted_at = t` and `dispute_closes_at = t +
 * 168 hours + grace`, with one `t = clock_timestamp()`. Call it as the transaction's last
 * statement, after executeOnce: it joins the receipt of `operationId` and updates nothing until
 * that receipt holds its outcome, so it cannot run before the receipt is completed; it then
 * throws, as it does when any change is missing. In the same statement the card takes `t` as the
 * instant of its first start, kept once set (a completion or an approval always follows a start),
 * and of its completion (FR-38: the effective completion is the approval's or the completion's own
 * time), replacing the provisional completion time.
 */
export async function anchorChanges(
  tx: Prisma.TransactionClient,
  operationId: string,
  changeIds: readonly string[],
  graceSeconds: number,
): Promise<void> {
  if (changeIds.length === 0) return;
  const [row] = await tx.$queryRaw<{ anchored: number }[]>`
    WITH anchored AS (
      UPDATE card_changes c
         SET persisted_at = t.at,
             dispute_closes_at = t.at + make_interval(hours => ${DISPUTE_WINDOW_HOURS}::integer,
                                                      secs => ${graceSeconds}::integer)
        FROM (SELECT clock_timestamp() AS at) t, operation_receipts r
       WHERE c.id = ANY(${changeIds}::uuid[])
         AND r.id = ${operationId}::uuid AND r.outcome_code IS NOT NULL
      RETURNING c.card_id, c.change_type, c.persisted_at
    ), stamped AS (
      UPDATE cards k
         SET first_started_at = COALESCE(k.first_started_at, a.persisted_at),
             effective_completed_at = CASE WHEN a.change_type IN ('COMPLETED', 'APPROVED')
                                           THEN a.persisted_at
                                           ELSE k.effective_completed_at END
        FROM anchored a
       WHERE k.id = a.card_id AND a.change_type IN ('STARTED', 'COMPLETED', 'APPROVED')
    )
    SELECT count(*)::integer AS anchored FROM anchored`;
  if (row?.anchored !== changeIds.length) {
    throw new Error('The changes were not anchored after the completed receipt.');
  }
}
