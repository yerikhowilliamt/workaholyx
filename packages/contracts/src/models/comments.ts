import { z } from 'zod';
import { cardPersonSchema } from './boards.js';

const timestampSchema = z.iso.datetime({ precision: 3 });

/**
 * What a comment command answers, the first time and for a duplicate alike (its stored outcome):
 * the comment's current version, which a delete leaves as it was.
 */
export const commentCommandResultSchema = z.strictObject({
  commentId: z.uuid(),
  versionNo: z.number().int().positive(),
});
export type CommentCommandResult = z.output<typeof commentCommandResultSchema>;

/**
 * What an edit or a delete answers when it conflicts with a change that can still be disputed and
 * is recorded as an objection of the card's case (code DISPUTE_RECORDED): the comment and its
 * unchanged version, the case and the objection.
 */
export const commentDisputeRecordedResultSchema = z.strictObject({
  commentId: z.uuid(),
  versionNo: z.number().int().positive(),
  caseId: z.uuid(),
  objectionId: z.uuid(),
});
export type CommentDisputeRecordedResult = z.output<typeof commentDisputeRecordedResultSchema>;

/**
 * One item of `GET /cards/:cardId/comments`, in creation order (ERD Q-08). `body` is the current
 * version's text and null once the comment is deleted; `editedAt` is when the current version was
 * written, null for a comment never edited. Earlier versions are read through the version page.
 */
export const commentItemSchema = z.strictObject({
  id: z.uuid(),
  author: cardPersonSchema,
  createdAt: timestampSchema,
  versionNo: z.number().int().positive(),
  /** The signed observed context of the comment's edit and delete (System Design §4.8.2). */
  contextRef: z.string().min(1),
  edited: z.boolean(),
  editedAt: timestampSchema.nullable(),
  deletedAt: timestampSchema.nullable(),
  body: z.string().min(1).nullable(),
});
export type CommentItem = z.output<typeof commentItemSchema>;

/** One item of `GET /comments/:commentId/versions`: every version, a deleted comment's too (FR-23). */
export const commentVersionItemSchema = z.strictObject({
  versionNo: z.number().int().positive(),
  body: z.string().min(1),
  createdAt: timestampSchema,
});
export type CommentVersionItem = z.output<typeof commentVersionItemSchema>;
