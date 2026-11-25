import { z } from 'zod';
import { emailedTokenSchema } from '../dto/identity.js';

/**
 * Response models of the account routes. Strict, so a test that parses a response fails on any
 * field the contract does not list.
 */

/** `GET /me` and the routes that start or rotate a session. */
export const currentUserSchema = z.strictObject({
  id: z.uuid(),
  name: z.string().min(1),
  email: z.string(),
  emailVerified: z.boolean(),
  hasPassword: z.boolean(),
  googleLinked: z.boolean(),
});
export type CurrentUser = z.output<typeof currentUserSchema>;

/** `POST /me/google-link/start`: the nonce of the linking attempt and when it expires. */
export const googleLinkStartSchema = z.strictObject({
  nonce: emailedTokenSchema,
  // An ISO 8601 UTC timestamp with milliseconds, as JSON serializes a Date.
  expiresAt: z.iso.datetime({ precision: 3 }),
});
export type GoogleLinkStart = z.output<typeof googleLinkStartSchema>;
