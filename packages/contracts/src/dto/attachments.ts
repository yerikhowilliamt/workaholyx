import { z } from 'zod';
import { limitedText } from '../text.js';
import { contextRefSchema, operationIdSchema } from './operations.js';
import { idParamSchema } from './organizations.js';

/** A path separator or any Unicode control character (category Cc: C0, DEL and C1). */
const FORBIDDEN_FILENAME_CHARACTER = /[/\\\p{Cc}]/u;

/**
 * The client's name for a file (FR-22, System Design §5.2): trimmed, 1 to 255 code points, with
 * no `/`, `\` or control character. Display only: never part of an object key or a log line, and
 * never what decides the format.
 */
export const attachmentFilenameSchema = limitedText(255)
  .min(1)
  .refine((name) => !FORBIDDEN_FILENAME_CHARACTER.test(name), {
    message: 'Filename must not contain a path separator or a control character',
  });

/**
 * The query of `POST /cards/:cardId/upload-attempts`. The body is the file's raw bytes with a
 * `Content-Length`; its format is detected from the bytes, so the request's `Content-Type` is not
 * read.
 */
export const uploadAttemptQuerySchema = z.strictObject({ filename: attachmentFilenameSchema });
export type UploadAttemptQuery = z.output<typeof uploadAttemptQuerySchema>;

/**
 * `POST /cards/:cardId/attachments` (FR-22): registers a stored upload attempt of the caller as
 * the card's file. `expectedVersion` is the card version the client read (System Design §4.8.2).
 */
export const finalizeAttachmentRequestSchema = z.strictObject({
  operationId: operationIdSchema,
  expectedVersion: z.number().int().nonnegative(),
  contextRef: contextRefSchema,
  // Lowercased: the ID is the file's ID and part of its object key, so one attempt has one key.
  uploadAttemptId: idParamSchema,
});
export type FinalizeAttachmentRequest = z.output<typeof finalizeAttachmentRequestSchema>;

/**
 * `POST /attachments/:attachmentId/remove` (FR-22): `expectedVersion` is the card version the
 * client read (System Design §4.8.2). The answer is the card command result `{ cardId, version }`.
 */
export const removeAttachmentRequestSchema = z.strictObject({
  operationId: operationIdSchema,
  expectedVersion: z.number().int().nonnegative(),
  contextRef: contextRefSchema,
});
export type RemoveAttachmentRequest = z.output<typeof removeAttachmentRequestSchema>;
