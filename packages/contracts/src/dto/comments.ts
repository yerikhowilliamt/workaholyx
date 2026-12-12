import { z } from 'zod';
import { limitedText, TEXT_LIMITS } from '../text.js';
import { contextRefSchema, operationIdSchema } from './operations.js';

/** A comment's text (FR-23, System Design §6.2): trimmed, nonblank, at most 5,000 code points. */
const commentBodySchema = limitedText(TEXT_LIMITS.comment).min(1);

/**
 * The comment version an edit or a delete is based on (System Design §4.8.2): a comment has its
 * own version, apart from the card's, and versions start at 1.
 */
const expectedVersionNoSchema = z.number().int().positive();

/** `POST /cards/:cardId/comments` (FR-23). Creation needs no version: comments never conflict. */
export const createCommentRequestSchema = z.strictObject({
  operationId: operationIdSchema,
  body: commentBodySchema,
});
export type CreateCommentRequest = z.output<typeof createCommentRequestSchema>;

/** `PATCH /comments/:commentId`: the author's new text, based on the version they read. */
export const editCommentRequestSchema = z.strictObject({
  operationId: operationIdSchema,
  expectedVersionNo: expectedVersionNoSchema,
  contextRef: contextRefSchema,
  body: commentBodySchema,
});
export type EditCommentRequest = z.output<typeof editCommentRequestSchema>;

/** `POST /comments/:commentId/delete`: the author's deletion, based on the version they read. */
export const deleteCommentRequestSchema = z.strictObject({
  operationId: operationIdSchema,
  expectedVersionNo: expectedVersionNoSchema,
  contextRef: contextRefSchema,
});
export type DeleteCommentRequest = z.output<typeof deleteCommentRequestSchema>;
