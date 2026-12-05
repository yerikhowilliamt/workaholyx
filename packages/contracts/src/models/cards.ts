import { z } from 'zod';
import {
  assignmentRoleSchema,
  boardStatusSchema,
  cardPersonSchema,
  cardPrioritySchema,
} from './boards.js';
import { cardStatusSchema } from './workspaces.js';

const timestampSchema = z.iso.datetime({ precision: 3 });

/** What a card command answers, the first time and for a duplicate alike (its stored outcome). */
export const cardCommandResultSchema = z.strictObject({
  cardId: z.uuid(),
  version: z.number().int().nonnegative(),
});
export type CardCommandResult = z.output<typeof cardCommandResultSchema>;

/** What a move answers: the board revision after it, since a move gives the card no version. */
export const cardMoveResultSchema = z.strictObject({
  cardId: z.uuid(),
  boardRevision: z.number().int().nonnegative(),
});
export type CardMoveResult = z.output<typeof cardMoveResultSchema>;

/**
 * `GET /cards/:cardId`: one consistent view of the card. `createdAt` is when its CREATED change
 * was persisted, as in the board summary. `heldRoles` names the assignments that are on hold; the
 * workspace's labels and timezone come with the board summary.
 */
export const cardDetailSchema = z.strictObject({
  id: z.uuid(),
  boardId: z.uuid(),
  workspaceId: z.uuid(),
  title: z.string().min(1),
  description: z.string().min(1).nullable(),
  status: cardStatusSchema,
  priority: cardPrioritySchema,
  dueAt: timestampSchema.nullable(),
  assignee: cardPersonSchema,
  reviewer: cardPersonSchema.nullable(),
  revisionRequested: z.boolean(),
  columnPosition: z.number().int(),
  version: z.number().int().nonnegative(),
  firstStartedAt: timestampSchema.nullable(),
  effectiveCompletedAt: timestampSchema.nullable(),
  createdAt: timestampSchema,
  heldRoles: z.array(assignmentRoleSchema),
  boardStatus: boardStatusSchema,
});
export type CardDetail = z.output<typeof cardDetailSchema>;
