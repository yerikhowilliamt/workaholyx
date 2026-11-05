import { z } from 'zod';

/**
 * Pagination meta of a cursor-paginated list. The cursor is opaque to clients; there is no
 * page number and no total. `nextCursor` is null exactly when there is no further page.
 */
export const cursorMetaSchema = z
  .strictObject({
    nextCursor: z.string().min(1).nullable(),
    hasMore: z.boolean(),
    limit: z.number().int().positive(),
  })
  .refine((meta) => meta.hasMore === (meta.nextCursor !== null), {
    message: 'nextCursor must be null exactly when hasMore is false',
    path: ['nextCursor'],
  });

export type CursorMeta = z.infer<typeof cursorMetaSchema>;
