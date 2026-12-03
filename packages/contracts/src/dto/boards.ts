import { z } from 'zod';
import { boardSortModeSchema } from '../models/boards.js';
import { limitedText, TEXT_LIMITS } from '../text.js';

const boardNameSchema = limitedText(TEXT_LIMITS.boardName).min(1);

// The column allows null; blank text says nothing, so it is stored null.
const boardDescriptionSchema = limitedText(TEXT_LIMITS.boardDescription).transform((text) =>
  text === '' ? null : text,
);

/** `POST /workspaces/:workspaceId/boards`. The board starts ACTIVE (FR-13). */
export const createBoardRequestSchema = z.strictObject({
  name: boardNameSchema,
  description: boardDescriptionSchema.optional(),
});
export type CreateBoardRequest = z.output<typeof createBoardRequestSchema>;

/**
 * `PATCH /boards/:boardId`: at least one field; `description: null` or blank clears it. An
 * ARCHIVED board is refused with BOARD_ARCHIVED (FR-41).
 */
export const updateBoardRequestSchema = z
  .strictObject({
    name: boardNameSchema.optional(),
    description: boardDescriptionSchema.nullable().optional(),
  })
  .refine((body) => body.name !== undefined || body.description !== undefined, {
    message: 'At least one field is required',
  });
export type UpdateBoardRequest = z.output<typeof updateBoardRequestSchema>;

/** `PUT /boards/:boardId/preference`: the caller's own sort mode (FR-39). */
export const updateBoardPreferenceRequestSchema = z.strictObject({
  sortMode: boardSortModeSchema,
});
export type UpdateBoardPreferenceRequest = z.output<typeof updateBoardPreferenceRequestSchema>;
