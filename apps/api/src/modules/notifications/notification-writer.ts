// Writes the in-app notifications of a card command (FR-25, ERD §2.7). A command calls it inside
// its `executeOnce`, after its change row is written, so the rows commit or roll back with the
// change and a duplicate operation never reaches it (System Design §4.7, V-04):
//
//   const changeId = await recordTransitionChange(tx, { ..., at });
//   await recordNotifications(tx, {
//     eventType: 'SUBMITTED_FOR_REVIEW', cardId, cardChangeId: changeId,
//     actorUserId: userId, recipientUserIds: [card.reviewerUserId], at,
//   });
import { uuidv7 } from '../../common/ids/uuidv7';
import type { NotificationEvent, Prisma } from '../../generated/prisma/client';

export interface NotificationInput {
  readonly eventType: NotificationEvent;
  readonly cardId: string;
  /** The change the event is about; null for a case event, which is about its `disputeCaseId`. */
  readonly cardChangeId: string | null;
  readonly actorUserId: string;
  /** Who is told; `null` (a role nobody holds) and the actor are left out, a repeat counts once. */
  readonly recipientUserIds: readonly (string | null)[];
  /** The command's write time, read after its last lock; becomes `createdAt` (page order). */
  readonly at: Prisma.Sql;
  /** The case a case event (`CONFLICT_*`, `MANUAL_DISPUTE_SUBMITTED`, `DISPUTE_RESOLVED`) is about. */
  readonly disputeCaseId?: string;
  /**
   * What the dedupe key is built from instead of the change: the objection of a conflict event,
   * the case of a decision (`<eventType>:<dedupeSource>`).
   */
  readonly dedupeSource?: string;
}

/**
 * Inserts one unread notification per distinct recipient other than the actor, holding references
 * only (ERD §2.7: no title, no text). The dedupe key is `<eventType>:<cardChangeId>`: one change
 * tells a person once. A plain INSERT on purpose: the unique key on `(recipientUserId, dedupeKey)`
 * is a backstop that fails the transaction when a change is written twice, never a silent skip.
 * Takes no lock through the lock helper. The foreign keys take FOR KEY SHARE: on the card row,
 * which the command already holds FOR UPDATE; on the change row, which the same transaction has
 * just inserted; and on the user rows, which only the `auth.*` paths lock FOR UPDATE and those hold
 * no card or board lock. So a card command can wait but not deadlock, and only a path that
 * already holds the card may call this.
 *
 * Returns the people it wrote a notification for, so the command can signal their badges.
 *
 * A case event passes its `disputeCaseId` and a `dedupeSource` (its objection or its case), so one
 * objection tells a person once, and no `cardChangeId`: the inbox item then names no change and
 * no "final on" date (B8 notification contract). Limit: an actor is still required; an event
 * without one (a system release of a handler) needs this contract extended first.
 */
export async function recordNotifications(
  tx: Prisma.TransactionClient,
  input: NotificationInput,
): Promise<string[]> {
  const source = input.dedupeSource ?? input.cardChangeId;
  if (source === null) throw new Error('A notification names a change or a dedupe source.');
  const recipients = new Set(input.recipientUserIds);
  recipients.delete(null);
  recipients.delete(input.actorUserId);
  for (const recipient of recipients) {
    await tx.$executeRaw`
      INSERT INTO notifications (id, recipient_user_id, actor_user_id, event_type, card_id,
                                 card_change_id, dispute_case_id, dedupe_key, created_at)
      VALUES (${uuidv7()}::uuid, ${recipient}::uuid, ${input.actorUserId}::uuid,
              ${input.eventType}::notification_event, ${input.cardId}::uuid,
              ${input.cardChangeId}::uuid, ${input.disputeCaseId ?? null}::uuid,
              ${`${input.eventType}:${source}`}, ${input.at})`;
  }
  return [...recipients] as string[];
}
