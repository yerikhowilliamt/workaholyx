import { z } from 'zod';
import { cardPrioritySchema } from '../models/boards.js';
import { limitedText, TEXT_LIMITS } from '../text.js';
import { operationIdSchema } from './operations.js';
import { idParamSchema } from './organizations.js';

// The column allows null; blank text says nothing, so it is stored null.
const cardDescriptionSchema = limitedText(TEXT_LIMITS.cardDescription).transform((text) =>
  text === '' ? null : text,
);

// The format alone allows year 0000 and offsets beyond ±15:59, which PostgreSQL refuses, and a
// UTC year outside 0001 to 9999, which the ISO form of an answer cannot write.
const dueAtSchema = z.iso.datetime({ offset: true }).refine((text) => {
  const offsetHours = /[+-](\d{2}):\d{2}$/.exec(text)?.[1];
  const year = new Date(text).getUTCFullYear();
  return Number(offsetHours ?? 0) <= 15 && year >= 1 && year <= 9999;
}, 'Not an instant that can be stored');

/**
 * `POST /boards/:boardId/cards` (FR-14). `dueAt` is an instant with an explicit offset; the
 * client converts a local deadline in the workspace timezone before sending it. A reviewer is
 * required exactly when the workspace requires review, which the server decides under its locks.
 */
export const createCardRequestSchema = z.strictObject({
  operationId: operationIdSchema,
  title: limitedText(TEXT_LIMITS.cardTitle).min(1),
  description: cardDescriptionSchema.optional(),
  // Lower-cased like a path ID, so the stored rows and the assignment rules compare the same form.
  assigneeUserId: idParamSchema,
  reviewerUserId: idParamSchema.optional(),
  dueAt: dueAtSchema.optional(),
  priority: cardPrioritySchema.optional(),
});
export type CreateCardRequest = z.output<typeof createCardRequestSchema>;
