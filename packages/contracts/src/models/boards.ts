import { z } from 'zod';

/**
 * Response models of the board routes. Strict, so a test that parses a response fails on any
 * field the contract does not list. Timestamps are ISO 8601 UTC with milliseconds.
 */

const timestampSchema = z.iso.datetime({ precision: 3 });

/** ERD BoardStatus. An ARCHIVED board is read-only (FR-41). */
export const boardStatusSchema = z.enum(['ACTIVE', 'ARCHIVED']);
export type BoardStatus = z.output<typeof boardStatusSchema>;

/**
 * A board. `boardRevision` advances on every change the board summary shows (System Design
 * §4.8.3); metadata edits are not among them.
 */
export const boardSchema = z.strictObject({
  id: z.uuid(),
  workspaceId: z.uuid(),
  name: z.string().min(1),
  description: z.string().min(1).nullable(),
  status: boardStatusSchema,
  archivedAt: timestampSchema.nullable(),
  boardRevision: z.number().int().nonnegative(),
});
export type Board = z.output<typeof boardSchema>;
