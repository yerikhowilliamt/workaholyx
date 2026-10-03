// The one error envelope every API error response uses (B0.9). The frontend
// parses responses with the same schema (F1), so a change here is a change to
// the API contract (AGENTS.md gate 7 after the Backend Gate).
import { z } from 'zod';

/**
 * Stable error codes. Later phases add business codes; existing codes are never
 * renamed or given another meaning.
 */
export const errorCodeSchema = z.enum([
  /**
   * The request body or path parameters failed their schema; `details` lists
   * each failed field of one failed part (body or params); a request invalid in
   * both parts reports only one of them.
   */
  'VALIDATION_FAILED',
  /**
   * The request could not be read, with its 4xx status (for example malformed
   * JSON, 400, or a body over the size limit, 413).
   */
  'MALFORMED_REQUEST',
  /** No route matches the request. */
  'NOT_FOUND',
  /**
   * A server error: 500, or a deliberate 5xx such as 503. The message is
   * generic by design.
   */
  'INTERNAL_ERROR',
  /** 401: the route needs a signed-in session and the request has none that is valid. */
  'UNAUTHENTICATED',
  /**
   * 401: sign-in failed. One code for an unknown email, an account without a
   * password and a wrong password, so the response does not reveal which.
   */
  'INVALID_CREDENTIALS',
  /** 403: the password was right, but the email address is not verified yet (FR-01). */
  'EMAIL_NOT_VERIFIED',
  /**
   * 403: the password was right, but password sign-in is refused until the
   * password is reset (restore reconciliation, System Design §5.4.4).
   */
  'PASSWORD_RESET_REQUIRED',
  /** 400: the emailed token is unknown, expired or already used (one code for all three). */
  'INVALID_TOKEN',
  /**
   * 403: a state-changing request whose `Origin` (or, without it, `Referer`) is
   * missing, `null` or not an allowed origin (B1.9).
   */
  'ORIGIN_NOT_ALLOWED',
  /**
   * 403: a state-changing request of a signed-in session without the session's
   * CSRF token in the `X-CSRF-Token` header (B1.9). `GET /me` returns the token.
   */
  'CSRF_TOKEN_INVALID',
  /** 429: too many requests; the `Retry-After` header gives the seconds to wait (B1.10). */
  'RATE_LIMITED',
]);
export type ErrorCode = z.infer<typeof errorCodeSchema>;

/** One failed field of a request that did not pass validation. */
export const fieldIssueSchema = z.object({
  /** Which part of the request the field belongs to. */
  location: z.enum(['body', 'params']),
  /** Path to the field inside that part; empty for the part as a whole. */
  path: z.array(z.union([z.string(), z.number()])),
  /** Zod issue code, for example `too_small` or `invalid_type`. */
  code: z.string(),
  message: z.string(),
});
export type FieldIssue = z.infer<typeof fieldIssueSchema>;

export const errorEnvelopeSchema = z.object({
  code: errorCodeSchema,
  message: z.string(),
  /** Field issues for `VALIDATION_FAILED`; empty for every other code. */
  details: z.array(fieldIssueSchema),
  /** Identifies the request in the server logs. */
  requestId: z.string().min(1),
});
export type ErrorEnvelope = z.infer<typeof errorEnvelopeSchema>;
