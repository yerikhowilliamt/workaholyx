import { z } from 'zod';
import { cardStatusSchema } from './workspaces.js';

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

/** ERD CardPriority. */
export const cardPrioritySchema = z.enum(['HIGH', 'NORMAL', 'LOW']);
export type CardPriority = z.output<typeof cardPrioritySchema>;

/**
 * ERD BoardSortMode: how the caller views a board's columns (FR-39). MANUAL shows the shared
 * order; AUTOMATIC sorts with comparePersonalSort on the client. Neither changes the shared order.
 */
export const boardSortModeSchema = z.enum(['MANUAL', 'AUTOMATIC']);
export type BoardSortMode = z.output<typeof boardSortModeSchema>;

/** ERD AssignmentRole: the role of an assignment, as a card's `heldRoles` names it. */
export const assignmentRoleSchema = z.enum(['ASSIGNEE', 'REVIEWER']);
export type AssignmentRole = z.output<typeof assignmentRoleSchema>;

/** ERD §2.8 DisputeOrigin: how a case opened. */
export const disputeOriginSchema = z.enum(['AUTOMATIC_CONFLICT', 'MANUAL']);
export type DisputeOrigin = z.output<typeof disputeOriginSchema>;

/** The open case of a card (at most one, ERD §5.2); the card's commands are frozen while it lasts. */
export const openCaseSchema = z.strictObject({ caseId: z.uuid(), origin: disputeOriginSchema });
export type OpenCase = z.output<typeof openCaseSchema>;

/** ERD §2.8 ChangeFinality: where a challenged change stands. */
export const changeFinalitySchema = z.enum([
  'OPEN',
  'UNDER_CASE',
  'FINAL',
  'RESOLVED',
  'SUPERSEDED',
  'NOT_APPLICABLE',
]);

/**
 * The outcome of a `DONE` or `CANCELLED` card (design.md §5.1): the change that set it and where it
 * stands. `finalAt` is when the window closes, so a client can show "final in 6 days"; null for
 * a resolution, which has no window (FR-30).
 */
export const cardOutcomeSchema = z.strictObject({
  changeId: z.uuid(),
  finality: changeFinalitySchema,
  finalAt: timestampSchema.nullable(),
});
export type CardOutcome = z.output<typeof cardOutcomeSchema>;

/**
 * The card's active deletion request (FR-33, design.md §5.1): `PENDING` while it waits out its
 * window, `PURGE_AUTHORIZED` once the irreversible cleanup is authorized (System Design §5.4.2
 * step 1). `earliestDeletionAt` is the end of the request's window.
 */
export const cardDeletionSchema = z.strictObject({
  state: z.enum(['PENDING', 'PURGE_AUTHORIZED']),
  earliestDeletionAt: timestampSchema,
});
export type CardDeletion = z.output<typeof cardDeletionSchema>;

/** A user a card names: the assignee or the reviewer. */
export const cardPersonSchema = z.strictObject({ id: z.uuid(), name: z.string().min(1) });
export type CardPerson = z.output<typeof cardPersonSchema>;

/**
 * A card of the board summary: stored card columns, plus `heldRoles`, which is derived from the
 * memberships when the summary is read, so a change to it does not move `boardRevision`.
 * `version` can also rise without `boardRevision`: an edit of the description alone and a file
 * added or removed change the card but not what the summary shows, so a client that holds this
 * summary reads the card again to learn such a version.
 * `createdAt` is when the card's CREATED change was persisted, the creation time the personal sort
 * uses (System Design §6.2).
 */
export const boardCardSchema = z.strictObject({
  id: z.uuid(),
  title: z.string().min(1),
  status: cardStatusSchema,
  priority: cardPrioritySchema,
  dueAt: timestampSchema.nullable(),
  columnPosition: z.number().int(),
  revisionRequested: z.boolean(),
  version: z.number().int().nonnegative(),
  /** The signed observed context the card's commands carry (System Design §4.8.2). */
  contextRef: z.string().min(1),
  createdAt: timestampSchema,
  assignee: cardPersonSchema,
  reviewer: cardPersonSchema.nullable(),
  /** The assignments on hold (FR-20), derived from the memberships when the summary is read. */
  heldRoles: z.array(assignmentRoleSchema),
  /** The card's open case, or null (System Design §4.5). */
  openCase: openCaseSchema.nullable(),
  /** The outcome of a finished card, or null (System Design §4.8.1). */
  outcome: cardOutcomeSchema.nullable(),
  /** The card's active deletion request, or null (FR-33). */
  deletion: cardDeletionSchema.nullable(),
});
export type BoardCard = z.output<typeof boardCardSchema>;

/** One column of the summary: a status of the workspace's policy, its label and its cards. */
export const boardColumnSchema = z.strictObject({
  status: cardStatusSchema,
  label: z.string().min(1),
  cards: z.array(boardCardSchema),
});
export type BoardColumn = z.output<typeof boardColumnSchema>;

/**
 * `GET /boards/:boardId`: one consistent view of the board (System Design §4.6), so
 * `board.boardRevision` matches the cards it lists (a card's `version` can be newer than the
 * revision shows, see `boardCardSchema`). The columns follow the workflow order; the review
 * statuses appear only when the workspace requires review. Cards are in the shared order.
 */
export const boardSummarySchema = z.strictObject({
  board: boardSchema,
  workspace: z.strictObject({
    id: z.uuid(),
    name: z.string().min(1),
    reviewRequired: z.boolean(),
    timezone: z.string().min(1),
  }),
  sortMode: boardSortModeSchema,
  columns: z.array(boardColumnSchema),
});
export type BoardSummary = z.output<typeof boardSummarySchema>;

/**
 * `GET /boards/:boardId/revision`: the revision probe (ADR-0006). It covers only the changes that
 * advance the revision, among them those a background job makes, which send no signal: a client
 * with the board open compares it with the last `boardRevision` it saw, on focus and at a bounded
 * interval, and refetches the summary when it is higher. A client that reconnects or regains
 * focus refetches the summary instead of trusting the comparison alone, because a hold, a label
 * or the review policy changes without advancing the revision.
 */
export const boardRevisionSchema = z.strictObject({
  boardId: z.uuid(),
  boardRevision: z.number().int().nonnegative(),
});
export type BoardRevision = z.output<typeof boardRevisionSchema>;

/** `PUT /boards/:boardId/preference`: the caller's sort mode on the board. */
export const boardPreferenceSchema = z.strictObject({ sortMode: boardSortModeSchema });
export type BoardPreference = z.output<typeof boardPreferenceSchema>;
