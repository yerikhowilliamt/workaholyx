import { z } from 'zod';

/**
 * The nine formats of FR-22 as the server detects them, the same set the attachments table's
 * CHECK allows (ERD §2.4). A JPEG is `image/jpeg` whether its name ends in `.jpg` or `.jpeg`.
 */
export const ATTACHMENT_CONTENT_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/csv',
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
] as const;

export const attachmentContentTypeSchema = z.enum(ATTACHMENT_CONTENT_TYPES);
export type AttachmentContentType = z.output<typeof attachmentContentTypeSchema>;

/**
 * What a stored upload attempt answers: the attempt to finalize before `expiresAt`, with the
 * size and the format the server found in the bytes.
 */
export const uploadAttemptResultSchema = z.strictObject({
  uploadAttemptId: z.uuid(),
  expiresAt: z.iso.datetime({ precision: 3 }),
  sizeBytes: z.number().int().min(1).max(10_000_000),
  contentType: attachmentContentTypeSchema,
});
export type UploadAttemptResult = z.output<typeof uploadAttemptResultSchema>;

/**
 * What a finalization answers, the first time and for a duplicate alike: the card's version after
 * it and the new file, whose ID is the upload attempt's.
 */
export const finalizeAttachmentResultSchema = z.strictObject({
  cardId: z.uuid(),
  version: z.number().int().nonnegative(),
  attachmentId: z.uuid(),
});
export type FinalizeAttachmentResult = z.output<typeof finalizeAttachmentResultSchema>;
