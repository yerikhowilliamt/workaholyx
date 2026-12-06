import { z } from 'zod';
import { limitedText } from '../text.js';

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
