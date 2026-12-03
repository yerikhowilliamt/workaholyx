import { z } from 'zod';

/**
 * Response models of the organization routes. Strict, so a test that parses a response fails on
 * any field the contract does not list. Timestamps are ISO 8601 UTC with milliseconds, as JSON
 * serializes a Date.
 */

const timestampSchema = z.iso.datetime({ precision: 3 });

export const roleSchema = z.enum(['OWNER', 'MEMBER']);
export type Role = z.output<typeof roleSchema>;

/** The status of a current episode: an ended one is never returned by these routes. */
export const currentMembershipStatusSchema = z.enum(['ACTIVE', 'DEACTIVATED']);
export type CurrentMembershipStatus = z.output<typeof currentMembershipStatusSchema>;

/** The caller's current episode in an organization. */
export const ownMembershipSchema = z.strictObject({
  id: z.uuid(),
  role: roleSchema,
  status: currentMembershipStatusSchema,
  joinedAt: timestampSchema,
  deactivatedAt: timestampSchema.nullable(),
});
export type OwnMembership = z.output<typeof ownMembershipSchema>;

/** An organization with the caller's membership: create, read, update and each list item. */
export const organizationSchema = z.strictObject({
  id: z.uuid(),
  name: z.string().min(1),
  description: z.string().min(1).nullable(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  membership: ownMembershipSchema,
});
export type Organization = z.output<typeof organizationSchema>;

/** One current episode of an organization's member list; `id` is the episode's ID. */
export const organizationMemberSchema = z.strictObject({
  id: z.uuid(),
  userId: z.uuid(),
  name: z.string().min(1),
  email: z.string().min(1),
  role: roleSchema,
  status: currentMembershipStatusSchema,
  joinedAt: timestampSchema,
  deactivatedAt: timestampSchema.nullable(),
});
export type OrganizationMember = z.output<typeof organizationMemberSchema>;

/** ERD MembershipStatus. */
export const membershipStatusSchema = z.enum(['ACTIVE', 'DEACTIVATED', 'ENDED']);
export type MembershipStatus = z.output<typeof membershipStatusSchema>;

/**
 * The member an administration command acted on (remove, deactivate, reactivate), in its new
 * state: a removed member is `ENDED` with `endedAt`, which the member list never shows.
 */
export const administeredMemberSchema = organizationMemberSchema.extend({
  status: membershipStatusSchema,
  endedAt: timestampSchema.nullable(),
});
export type AdministeredMember = z.output<typeof administeredMemberSchema>;

/**
 * One current episode of a workspace's member list; `id` is the workspace episode's ID. Every
 * effective member reads the list, so it carries no email address. `status` is the workspace
 * episode's own; the role is effective only while `organizationStatus` is `ACTIVE` as well.
 * `reviewerEligible` is the episode's own flag (FR-12): it starts false in every new episode.
 */
export const workspaceMemberSchema = z.strictObject({
  id: z.uuid(),
  userId: z.uuid(),
  name: z.string().min(1),
  role: roleSchema,
  status: currentMembershipStatusSchema,
  organizationStatus: currentMembershipStatusSchema,
  reviewerEligible: z.boolean(),
  joinedAt: timestampSchema,
  deactivatedAt: timestampSchema.nullable(),
});
export type WorkspaceMember = z.output<typeof workspaceMemberSchema>;

/**
 * The workspace member a command acted on (remove, deactivate, reactivate), in its new state. The
 * organization episode stays current, since a workspace command never ends it.
 */
export const administeredWorkspaceMemberSchema = workspaceMemberSchema.extend({
  status: membershipStatusSchema,
  endedAt: timestampSchema.nullable(),
});
export type AdministeredWorkspaceMember = z.output<typeof administeredWorkspaceMemberSchema>;

/** ERD InvitationStatus. */
export const invitationStatusSchema = z.enum([
  'PENDING',
  'ACCEPTED',
  'CANCELLED',
  'SUPERSEDED',
  'INVALIDATED',
  'EXPIRED',
]);
export type InvitationStatus = z.output<typeof invitationStatusSchema>;

/** The workspace a workspace invitation grants; null for an organization invitation. */
export const invitedWorkspaceSchema = z.strictObject({ id: z.uuid(), name: z.string().min(1) });
export type InvitedWorkspace = z.output<typeof invitedWorkspaceSchema>;

/**
 * An invitation as its administrators see it: issue, cancel, resend and each list item, at
 * organization and at workspace scope. The token is never part of it; it reaches only the invited
 * address, by email.
 */
export const invitationSchema = z.strictObject({
  id: z.uuid(),
  workspace: invitedWorkspaceSchema.nullable(),
  email: z.string().min(1),
  role: roleSchema,
  status: invitationStatusSchema,
  inviterUserId: z.uuid(),
  expiresAt: timestampSchema,
  createdAt: timestampSchema,
});
export type Invitation = z.output<typeof invitationSchema>;

/**
 * The answer of `POST /invitations/accept`: the scope granted, the role, and whether the caller
 * joined (a new episode) or was promoted in their current episode of that scope (D-20).
 * `workspaceId` is null for an organization invitation; for a workspace invitation the outcome is
 * the workspace episode's, also when an organization episode was created with it (D-15).
 */
export const invitationAcceptanceSchema = z.strictObject({
  organizationId: z.uuid(),
  workspaceId: z.uuid().nullable(),
  role: roleSchema,
  outcome: z.enum(['JOINED', 'PROMOTED']),
});
export type InvitationAcceptance = z.output<typeof invitationAcceptanceSchema>;

/**
 * A pending invitation for the caller's own address (`GET /me/invitations`). It carries no token
 * and no inviter: the invitation is accepted from the emailed link only.
 */
export const myInvitationSchema = z.strictObject({
  id: z.uuid(),
  organization: z.strictObject({ id: z.uuid(), name: z.string().min(1) }),
  workspace: invitedWorkspaceSchema.nullable(),
  role: roleSchema,
  expiresAt: timestampSchema,
  createdAt: timestampSchema,
});
export type MyInvitation = z.output<typeof myInvitationSchema>;
