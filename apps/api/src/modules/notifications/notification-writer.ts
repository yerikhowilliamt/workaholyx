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
  readonly cardChangeId: string;
  readonly actorUserId: string;
  /** Who is told; `null` (a role nobody holds) and the actor are left out, a repeat counts once. */
  readonly recipientUserIds: readonly (string | null)[];
  /** The command's write time, read after its last lock; becomes `createdAt` (page order). */
  readonly at: Prisma.Sql;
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
 * Limit: it writes the events of a card change only, so an actor and a change are required and the
 * dedupe key is built from the change. A case event (no actor or no change, a `disputeCaseId`,
 * other recipients) needs this contract extended, with its path-table roles, before it is written.
 */
export async function recordNotifications(
  tx: Prisma.TransactionClient,
  input: NotificationInput,
): Promise<string[]> {
  const recipients = new Set(input.recipientUserIds);
  recipients.delete(null);
  recipients.delete(input.actorUserId);
  for (const recipient of recipients) {
    await tx.$executeRaw`
      INSERT INTO notifications (id, recipient_user_id, actor_user_id, event_type, card_id,
                                 card_change_id, dedupe_key, created_at)
      VALUES (${uuidv7()}::uuid, ${recipient}::uuid, ${input.actorUserId}::uuid,
              ${input.eventType}::notification_event, ${input.cardId}::uuid,
              ${input.cardChangeId}::uuid, ${`${input.eventType}:${input.cardChangeId}`},
              ${input.at})`;
  }
  return [...recipients] as string[];
}
