import { z } from 'zod';
import { pageQuerySchema } from './organizations.js';

/**
 * The query of `GET /notifications`: `pageQuerySchema` with the inbox's own cursor. The cursor is
 * the `nextCursor` of the previous page, opaque to clients; it carries its position in the list,
 * so the server never looks a row up for it and a page after a notification that is gone since
 * answers like any other. Only its alphabet and length are checked here; the server refuses a
 * cursor that does not decode.
 */
export const inboxPageQuerySchema = pageQuerySchema.extend({
  cursor: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,128}$/)
    .optional(),
});
export type InboxPageQuery = z.output<typeof inboxPageQuerySchema>;
