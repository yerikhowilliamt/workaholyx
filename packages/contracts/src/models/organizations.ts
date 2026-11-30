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
