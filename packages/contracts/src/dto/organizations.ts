import { z } from 'zod';
import { roleSchema } from '../models/organizations.js';
import { limitedText, TEXT_LIMITS } from '../text.js';
import { emailedTokenSchema, emailSchema } from './identity.js';

/**
 * Request schemas of the organization routes. Bodies and queries are strict objects: an unknown
 * key fails. No request names an organization in its body; the organization comes from the path.
 */

/** Page size of every governance list: 50 when absent, at most 100. */
export const PAGE_LIMIT = Object.freeze({ default: 50, max: 100 } as const);

/**
 * A path ID, such as `:organizationId`, lower-cased: UUIDs are case-insensitive (RFC 9562), and
 * stored IDs and the lock helper use the lower-case form. A malformed ID is a validation failure,
 * not a 404.
 */
export const idParamSchema = z.uuid().toLowerCase();

const organizationNameSchema = limitedText(TEXT_LIMITS.organizationName).min(1);

// The column allows null and has no nonblank check; blank text says nothing, so it is stored null.
const organizationDescriptionSchema = limitedText(TEXT_LIMITS.organizationDescription).transform(
  (text) => (text === '' ? null : text),
);

/** `POST /organizations`. An absent description is stored null. */
export const createOrganizationRequestSchema = z.strictObject({
  name: organizationNameSchema,
  description: organizationDescriptionSchema.optional(),
});
export type CreateOrganizationRequest = z.output<typeof createOrganizationRequestSchema>;

/** `PATCH /organizations/:organizationId`: at least one field; `description: null` clears it. */
export const updateOrganizationRequestSchema = z
  .strictObject({
    name: organizationNameSchema.optional(),
    description: organizationDescriptionSchema.nullable().optional(),
  })
  .refine((body) => body.name !== undefined || body.description !== undefined, {
    message: 'At least one field is required',
  });
export type UpdateOrganizationRequest = z.output<typeof updateOrganizationRequestSchema>;

/**
 * The query of a cursor-paginated list. `limit` is a decimal integer from 1 to PAGE_LIMIT.max.
 * `cursor` is the `nextCursor` of the previous page, opaque to clients. The route accepts any
 * row of the list's scope as a cursor, also one that has left the list since (an ended episode),
 * so paging goes on when a row changes between pages; any other cursor is refused.
 */
export const pageQuerySchema = z.strictObject({
  limit: z
    .string()
    .regex(/^[0-9]{1,4}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(PAGE_LIMIT.max))
    .default(PAGE_LIMIT.default),
  cursor: idParamSchema.optional(),
});
export type PageQuery = z.output<typeof pageQuerySchema>;

/**
 * `POST /organizations/:organizationId/invitations` and `POST /workspaces/:workspaceId/invitations`.
 * The address is trimmed and lower-cased as at
 * registration; the stored column is case-insensitive as well.
 */
export const createInvitationRequestSchema = z.strictObject({
  email: emailSchema,
  role: roleSchema,
});
export type CreateInvitationRequest = z.output<typeof createInvitationRequestSchema>;

/**
 * `POST /invitations/accept`, for an organization or a workspace invitation. The token is the one
 * emailed to the invited address; nothing else is accepted, so the body cannot name an
 * organization or a workspace: the invitation row decides the scope.
 */
export const acceptInvitationRequestSchema = z.strictObject({ token: emailedTokenSchema });
export type AcceptInvitationRequest = z.output<typeof acceptInvitationRequestSchema>;
