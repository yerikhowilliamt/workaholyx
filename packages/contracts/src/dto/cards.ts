import { z } from 'zod';
import { cardPrioritySchema } from '../models/boards.js';
import { limitedText, TEXT_LIMITS } from '../text.js';
import { operationIdSchema } from './operations.js';

// The column allows null; blank text says nothing, so it is stored null.
const cardDescriptionSchema = limitedText(TEXT_LIMITS.cardDescription).transform((text) =>
  text === '' ? null : text,
);

/**
 * `POST /boards/:boardId/cards` (FR-14). `dueAt` is an instant with an explicit offset; the
 * client converts a local deadline in the workspace timezone before sending it. A reviewer is
 * required exactly when the workspace requires review, which the server decides under its locks.
 */
export const createCardRequestSchema = z.strictObject({
  operationId: operationIdSchema,
  title: limitedText(TEXT_LIMITS.cardTitle).min(1),
  description: cardDescriptionSchema.optional(),
  assigneeUserId: z.uuid(),
  reviewerUserId: z.uuid().optional(),
  dueAt: z.iso.datetime({ offset: true }).optional(),
  priority: cardPrioritySchema.optional(),
});
export type CreateCardRequest = z.output<typeof createCardRequestSchema>;
