import { z } from 'zod';
import { cardPersonSchema } from './boards.js';

const timestampSchema = z.iso.datetime({ precision: 3 });

/** ERD §2.8 `NotificationEvent`: the FR-25 events; the client builds the sentence from it. */
export const notificationEventSchema = z.enum([
  'ASSIGNED',
  'SUBMITTED_FOR_REVIEW',
  'REVISION_REQUESTED',
  'APPROVED',
  'CARD_INFO_CHANGED',
  'CARD_CANCELLED',
  'CONFLICT_WARNING',
  'CONFLICT_DETECTED',
  'MANUAL_DISPUTE_SUBMITTED',
  'DISPUTE_RESOLVED',
]);
export type NotificationEvent = z.output<typeof notificationEventSchema>;

/**
 * One item of `GET /notifications`, newest first. A notification holds references only (ERD
 * §2.7): the card's title is read at request time, so it is the current one. `actor` is null for
 * a system event and `cardChangeId` for a case event. `disputeClosesAt` is the end of the dispute
 * window of the change `cardChangeId` names, as the server stamped it (design.md §6.8: "final on"),
 * so a client never computes it or pages the card's history for it; null without a change.
 */
export const notificationItemSchema = z.strictObject({
  id: z.uuid(),
  eventType: notificationEventSchema,
  createdAt: timestampSchema,
  readAt: timestampSchema.nullable(),
  actor: cardPersonSchema.nullable(),
  card: z.strictObject({
    id: z.uuid(),
    title: z.string().min(1),
    boardId: z.uuid(),
    workspaceId: z.uuid(),
  }),
  cardChangeId: z.uuid().nullable(),
  disputeClosesAt: timestampSchema.nullable(),
});
export type NotificationItem = z.output<typeof notificationItemSchema>;

/** `GET /notifications/unread-count`: the exact number of visible unread notifications. */
export const unreadCountSchema = z.strictObject({ unreadCount: z.number().int().nonnegative() });
export type UnreadCount = z.output<typeof unreadCountSchema>;

/** `POST /notifications/:notificationId/read`: the first `readAt`, also on a repeat. */
export const markReadResultSchema = z.strictObject({
  notificationId: z.uuid(),
  readAt: timestampSchema,
});
export type MarkReadResult = z.output<typeof markReadResultSchema>;
