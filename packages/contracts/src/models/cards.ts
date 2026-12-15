import { z } from 'zod';
import {
  assignmentRoleSchema,
  boardStatusSchema,
  cardPersonSchema,
  cardPrioritySchema,
  cardOutcomeSchema,
  changeFinalitySchema,
  openCaseSchema,
  cardDeletionSchema,
} from './boards.js';
import { attachmentContentTypeSchema } from './attachments.js';
import { cardStatusSchema } from './workspaces.js';

const timestampSchema = z.iso.datetime({ precision: 3 });

/** What a card command answers, the first time and for a duplicate alike (its stored outcome). */
export const cardCommandResultSchema = z.strictObject({
  cardId: z.uuid(),
  version: z.number().int().nonnegative(),
});
export type CardCommandResult = z.output<typeof cardCommandResultSchema>;

/**
 * What a card or file command, or a manual dispute, answers with code `DISPUTE_RECORDED` (System
 * Design §4.8.2 step 4, FR-36): it became an objection of the card's case, because it conflicted
 * with a change that can still be disputed or because it was a manual dispute. `version` is the
 * card's current version, unchanged by the command; a comment command answers
 * `commentDisputeRecordedResultSchema`.
 */
export const disputeRecordedResultSchema = z.strictObject({
  cardId: z.uuid(),
  version: z.number().int().nonnegative(),
  caseId: z.uuid(),
  objectionId: z.uuid(),
});
export type DisputeRecordedResult = z.output<typeof disputeRecordedResultSchema>;

/** What a move answers: the board revision after it, since a move gives the card no version. */
export const cardMoveResultSchema = z.strictObject({
  cardId: z.uuid(),
  boardRevision: z.number().int().nonnegative(),
});
export type CardMoveResult = z.output<typeof cardMoveResultSchema>;

/** ERD §2.8 AttachmentState: a removed file is retained, a purged one has no bytes left. */
export const attachmentStateSchema = z.enum(['ACTIVE', 'REMOVED', 'PURGED']);
export type AttachmentState = z.output<typeof attachmentStateSchema>;

/**
 * An active file of `GET /cards/:cardId` (FR-22): its name as uploaded, its size and the format
 * the server detected, who uploaded it and when the change that added it was persisted.
 */
export const cardAttachmentSchema = z.strictObject({
  id: z.uuid(),
  filename: z.string().min(1),
  sizeBytes: z.number().int().positive(),
  contentType: attachmentContentTypeSchema,
  uploader: cardPersonSchema,
  uploadedAt: timestampSchema,
});
export type CardAttachment = z.output<typeof cardAttachmentSchema>;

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
  /** The signed observed context the card's commands carry (System Design §4.8.2). */
  contextRef: z.string().min(1),
  firstStartedAt: timestampSchema.nullable(),
  effectiveCompletedAt: timestampSchema.nullable(),
  createdAt: timestampSchema,
  heldRoles: z.array(assignmentRoleSchema),
  /** The card's open case, or null: its commands are frozen while one is open (FR-37). */
  openCase: openCaseSchema.nullable(),
  /** The outcome of a finished card, or null (System Design §4.8.1). */
  outcome: cardOutcomeSchema.nullable(),
  /** The card's active deletion request, or null (FR-33). */
  deletion: cardDeletionSchema.nullable(),
  boardStatus: boardStatusSchema,
  /** The active files, oldest first; retained files are reached through the history. */
  attachments: z.array(cardAttachmentSchema),
});
export type CardDetail = z.output<typeof cardDetailSchema>;

/** ERD §2.8 CardChangeType: every kind of change a card's history can hold. */
export const cardChangeTypeSchema = z.enum([
  'CREATED',
  'STARTED',
  'SUBMITTED',
  'COMPLETED',
  'REVIEW_STARTED',
  'REVISION_REQUESTED',
  'APPROVED',
  'CANCELLED',
  'METADATA_EDITED',
  'ASSIGNMENT_REPLACED',
  'ATTACHMENT_ADDED',
  'ATTACHMENT_REMOVED',
  'COMMENT_EDITED',
  'COMMENT_DELETED',
  'DELETION_REQUESTED',
  'RESOLUTION_APPLIED',
]);
export type CardChangeType = z.output<typeof cardChangeTypeSchema>;

/** ERD §2.8 ReplacementReason; `INITIAL` marks the assignments a card was created with. */
export const replacementReasonSchema = z.enum([
  'INITIAL',
  'MEMBER_LEFT',
  'MEMBER_REMOVED',
  'MEMBER_DEACTIVATED',
  'REVIEWER_ELIGIBILITY_REVOKED',
]);
export type ReplacementReason = z.output<typeof replacementReasonSchema>;

/**
 * One change of `GET /cards/:cardId/changes` (FR-24), in `sequence` order. `fields` holds the
 * before and after values of a metadata edit (a `DUE_AT` value as an ISO-8601 UTC instant),
 * `assignments` the initial assignments and the replacements. `comment` names the comment of a
 * COMMENT_EDITED or COMMENT_DELETED change and the version an edit created (null for a delete); its
 * text is read through the version page, so a page of history stays small. `attachment` names the
 * file of an ATTACHMENT_ADDED or ATTACHMENT_REMOVED change, with its state now. `finality` is where
 * the change stands, and `disputeClosesAt` when its window closes.
 */
export const cardHistoryItemSchema = z.strictObject({
  id: z.uuid(),
  sequence: z.number().int().positive(),
  changeType: cardChangeTypeSchema,
  actor: cardPersonSchema,
  fromStatus: cardStatusSchema.nullable(),
  toStatus: cardStatusSchema.nullable(),
  workSummary: z.string().min(1).nullable(),
  reason: z.string().min(1).nullable(),
  fields: z.array(
    z.strictObject({
      field: z.enum(['TITLE', 'DESCRIPTION', 'DUE_AT', 'PRIORITY']),
      before: z.string().nullable(),
      after: z.string().nullable(),
    }),
  ),
  assignments: z.array(
    z.strictObject({
      role: assignmentRoleSchema,
      previous: cardPersonSchema.nullable(),
      next: cardPersonSchema,
      reason: replacementReasonSchema,
    }),
  ),
  comment: z
    .strictObject({ id: z.uuid(), versionNo: z.number().int().positive().nullable() })
    .nullable(),
  attachment: z
    .strictObject({
      id: z.uuid(),
      filename: z.string().min(1),
      sizeBytes: z.number().int().positive(),
      contentType: attachmentContentTypeSchema,
      state: attachmentStateSchema,
    })
    .nullable(),
  persistedAt: timestampSchema,
  disputeClosesAt: timestampSchema.nullable(),
  finality: changeFinalitySchema,
});
export type CardHistoryItem = z.output<typeof cardHistoryItemSchema>;
