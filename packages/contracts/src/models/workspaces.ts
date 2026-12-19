import { z } from 'zod';
import { currentMembershipStatusSchema, roleSchema } from './organizations.js';

/**
 * Response models of the workspace routes. Strict, so a test that parses a response fails on any
 * field the contract does not list. Timestamps are ISO 8601 UTC with milliseconds.
 */

const timestampSchema = z.iso.datetime({ precision: 3 });

/** ERD CardStatus, in workflow order. */
export const cardStatusSchema = z.enum([
  'TO_DO',
  'IN_PROGRESS',
  'AWAITING_REVIEW',
  'IN_REVIEW',
  'DONE',
  'CANCELLED',
]);
export type CardStatus = z.output<typeof cardStatusSchema>;

/** ERD WorkspaceStatus. */
export const workspaceStatusSchema = z.enum(['PENDING_ACTIVATION', 'ACTIVE']);
export type WorkspaceStatus = z.output<typeof workspaceStatusSchema>;

/** The display name of every status of a workspace (FR-11): always all six. */
export const statusLabelsSchema = z.strictObject(
  Object.fromEntries(
    cardStatusSchema.options.map((status) => [status, z.string().min(1)]),
  ) as Record<CardStatus, z.ZodString>,
);
export type StatusLabels = z.output<typeof statusLabelsSchema>;

/**
 * The caller's current workspace episode. `status` is the workspace episode's own; the role is
 * effective only while the organization episode is ACTIVE as well.
 */
export const ownWorkspaceMembershipSchema = z.strictObject({
  role: roleSchema,
  status: currentMembershipStatusSchema,
  reviewerEligible: z.boolean(),
});
export type OwnWorkspaceMembership = z.output<typeof ownWorkspaceMembershipSchema>;

/**
 * A workspace as a list item. `reviewPolicyLocked` is true once the first card was created
 * (FR-11). `membership` is null when the caller reads through the Organization Owner grant
 * without a workspace episode of their own (FR-10).
 */
export const workspaceSchema = z.strictObject({
  id: z.uuid(),
  organizationId: z.uuid(),
  name: z.string().min(1),
  description: z.string().min(1).nullable(),
  status: workspaceStatusSchema,
  activatedAt: timestampSchema.nullable(),
  reviewRequired: z.boolean(),
  reviewPolicyLocked: z.boolean(),
  timezone: z.string().min(1),
  membership: ownWorkspaceMembershipSchema.nullable(),
});
export type Workspace = z.output<typeof workspaceSchema>;

/** A workspace with its status labels: creation and read. */
export const workspaceDetailSchema = workspaceSchema.extend({ labels: statusLabelsSchema });
export type WorkspaceDetail = z.output<typeof workspaceDetailSchema>;

/**
 * One item of `GET /workspaces/:workspaceId/deletion-records` (ERD Q-17, AC-47), newest first: a
 * card that was permanently deleted, who requested it (with the current display name) and when
 * the purge completed. IDs and times only: nothing of the card's content survives its purge.
 */
export const deletionRecordSchema = z.strictObject({
  cardId: z.uuid(),
  deletedBy: z.strictObject({ userId: z.uuid(), name: z.string().min(1) }),
  deletedAt: timestampSchema,
});
export type DeletionRecord = z.output<typeof deletionRecordSchema>;
