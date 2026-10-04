// Account access (PRD FR-01; B1.6 registration and email verification, B1.8
// login, logout and the current user, B1.9 the CSRF token, B1.11 password
// reset and change, B1.12 Google sign-in, B1.13 adding a password and linking
// Google). The length bounds are not constants of
// this package: the API owns them (System Design §6.2 for the user name, its
// tuning values for the email and password bounds) and builds the request
// schemas with them, so the frontend gets the same numbers through the API
// contract fixed at the Backend Gate instead of a second copy here.
import { z } from 'zod';

/** The bounds the account request schemas apply. */
export interface AccountLimits {
  /** User name, Unicode code points after trimming (System Design §6.2). */
  readonly nameMaxLength: number;
  /** Email address, characters after trimming (ASCII only, see `email` below). */
  readonly emailMaxLength: number;
  /** Password, Unicode code points after NFKC normalization. */
  readonly passwordMinLength: number;
  readonly passwordMaxLength: number;
}

/** A lone UTF-16 surrogate: not a character, and UTF-8 would turn it into U+FFFD. */
const UNPAIRED_SURROGATE = /\p{Cs}/u;

/** Length in Unicode code points (what PostgreSQL's `char_length` counts), not UTF-16 units. */
export function codePointLength(value: string): number {
  return Array.from(value).length;
}

function nameSchema(limits: AccountLimits) {
  return z
    .string()
    .trim()
    .min(1, 'The name must not be blank.')
    .refine((value) => codePointLength(value) <= limits.nameMaxLength, {
      message: `The name must be at most ${String(limits.nameMaxLength)} characters.`,
    });
}

/**
 * Trimmed, bounded, and a plain ASCII address (Zod's email format). Case is not
 * changed: `users.email` is citext, so uniqueness and lookups ignore case.
 */
function emailSchema(limits: AccountLimits) {
  return z.string().trim().max(limits.emailMaxLength).pipe(z.email());
}

/**
 * The email rule of the account requests, for an address that does not come
 * from a request body (the `email` claim of a Google ID token, B1.12).
 */
export function createEmailSchema(limits: AccountLimits) {
  return emailSchema(limits);
}

/**
 * Checked, never transformed: the hasher applies NFKC itself. No composition
 * rules, no trimming, no truncation (B1.5 handoff). Messages never quote the value.
 */
function passwordSchema(minLength: number, maxLength: number) {
  return z.string().superRefine((value, context) => {
    if (UNPAIRED_SURROGATE.test(value)) {
      context.addIssue({ code: 'custom', message: 'The password contains an invalid character.' });
      return;
    }
    const length = codePointLength(value.normalize('NFKC'));
    if (length < minLength) {
      context.addIssue({
        code: 'custom',
        message: `The password must be at least ${String(minLength)} characters.`,
      });
    } else if (length > maxLength) {
      context.addIssue({
        code: 'custom',
        message: `The password must be at most ${String(maxLength)} characters.`,
      });
    }
  });
}

/** `POST /auth/register` body. */
export function createRegisterRequestSchema(limits: AccountLimits) {
  return z.object({
    name: nameSchema(limits),
    email: emailSchema(limits),
    password: passwordSchema(limits.passwordMinLength, limits.passwordMaxLength),
  });
}
export type RegisterRequest = z.output<ReturnType<typeof createRegisterRequestSchema>>;

/**
 * `POST /auth/register` response (202). The same for a new address and for one
 * that already has an account, so the response does not reveal which.
 */
export const registerResponseSchema = z.object({ status: z.literal('accepted') });
export type RegisterResponse = z.infer<typeof registerResponseSchema>;

/**
 * `POST /auth/verify-email` body: the token from the emailed link's fragment.
 * Any string that is not a live verification token gets the one generic
 * `INVALID_TOKEN` error, so the bound is loose on purpose.
 */
export const verifyEmailRequestSchema = z.object({ token: z.string().min(1).max(256) });
export type VerifyEmailRequest = z.infer<typeof verifyEmailRequestSchema>;

/** `POST /auth/verify-email` response (200). */
export const verifyEmailResponseSchema = z.object({ status: z.literal('verified') });
export type VerifyEmailResponse = z.infer<typeof verifyEmailResponseSchema>;

/**
 * `POST /auth/login` body. The password only has to be non-empty and within the
 * maximum: a stored password may predate a change of the minimum.
 */
export function createLoginRequestSchema(limits: AccountLimits) {
  return z.object({
    email: emailSchema(limits),
    password: passwordSchema(1, limits.passwordMaxLength),
  });
}
export type LoginRequest = z.output<ReturnType<typeof createLoginRequestSchema>>;

/** The signed-in user's identity. */
export const currentUserSchema = z.object({
  userId: z.uuid(),
  name: z.string(),
  email: z.string(),
});
export type CurrentUser = z.infer<typeof currentUserSchema>;

/**
 * Request header that carries the session's CSRF token on every state-changing
 * request of a signed-in session (B1.9). Header names are case-insensitive.
 */
export const CSRF_HEADER = 'x-csrf-token';

/**
 * `GET /me` response (200), also the body of a successful `POST /auth/login`:
 * the user plus the CSRF token of the current session, to send back in the
 * `X-CSRF-Token` header (B1.9). A new session (sign-in, password change) has a
 * new token; read it again from `GET /me` after a `CSRF_TOKEN_INVALID` error.
 */
export const sessionUserSchema = currentUserSchema.extend({ csrfToken: z.string().min(1) });
export type SessionUser = z.infer<typeof sessionUserSchema>;

/**
 * `POST /auth/password-reset/request` body (B1.11). The answer is the same
 * whether or not the address has an account with a password.
 */
export function createPasswordResetRequestSchema(limits: AccountLimits) {
  return z.object({ email: emailSchema(limits) });
}
export type PasswordResetRequest = z.output<ReturnType<typeof createPasswordResetRequestSchema>>;

/** `POST /auth/password-reset/request` response (202), whatever the address. */
export const passwordResetRequestResponseSchema = z.object({ status: z.literal('accepted') });
export type PasswordResetRequestResponse = z.infer<typeof passwordResetRequestResponseSchema>;

/**
 * `POST /auth/password-reset/confirm` body (B1.11): the token from the emailed
 * link's fragment and the new password. Any string that is not a live reset
 * token gets the one generic `INVALID_TOKEN` error.
 */
export function createPasswordResetConfirmSchema(limits: AccountLimits) {
  return z.object({
    token: z.string().min(1).max(256),
    newPassword: passwordSchema(limits.passwordMinLength, limits.passwordMaxLength),
  });
}
export type PasswordResetConfirm = z.output<ReturnType<typeof createPasswordResetConfirmSchema>>;

/**
 * `POST /auth/password-reset/confirm` response (200). Every session of the
 * account has been revoked; the user signs in with the new password.
 */
export const passwordResetConfirmResponseSchema = z.object({ status: z.literal('reset') });
export type PasswordResetConfirmResponse = z.infer<typeof passwordResetConfirmResponseSchema>;

/**
 * `POST /account/password/change` body (B1.11). The current password only has
 * to be non-empty and within the maximum, as at sign-in. The response is a
 * `SessionUser`: the session is rotated, so its CSRF token is new.
 */
export function createPasswordChangeRequestSchema(limits: AccountLimits) {
  return z.object({
    currentPassword: passwordSchema(1, limits.passwordMaxLength),
    newPassword: passwordSchema(limits.passwordMinLength, limits.passwordMaxLength),
  });
}
export type PasswordChangeRequest = z.output<ReturnType<typeof createPasswordChangeRequestSchema>>;

/**
 * A Google ID token as the Google Identity Services library hands it to the
 * web app (a JWT of a few hundred to about two thousand characters). The API
 * verifies it; the bound only stops oversized input before verification.
 */
const googleIdTokenSchema = z.string().min(1).max(4096);

/**
 * `POST /auth/google` body (B1.12). The response is a `SessionUser` (200),
 * like `POST /auth/login`, whether the account already existed or was created
 * by this sign-in. An address that already belongs to another account is
 * refused with `GOOGLE_ACCOUNT_LINK_REQUIRED`: the user signs in to that
 * account and links Google from it (`POST /account/google-link/start`).
 */
export const googleSignInRequestSchema = z.object({ idToken: googleIdTokenSchema });
export type GoogleSignInRequest = z.infer<typeof googleSignInRequestSchema>;

/**
 * `POST /account/password` body (B1.13): adds a password to an account that
 * has none (a Google-first account). The password follows the same bounds as
 * at registration. An account that already has a password is refused with
 * `PASSWORD_ALREADY_SET` (use `POST /account/password/change`).
 */
export function createPasswordAddRequestSchema(limits: AccountLimits) {
  return z.object({
    password: passwordSchema(limits.passwordMinLength, limits.passwordMaxLength),
  });
}
export type PasswordAddRequest = z.output<ReturnType<typeof createPasswordAddRequestSchema>>;

/** `POST /account/password` response (200). The session is unchanged. */
export const passwordAddResponseSchema = z.object({ status: z.literal('added') });
export type PasswordAddResponse = z.infer<typeof passwordAddResponseSchema>;

/**
 * `POST /account/google-link/start` response (200, B1.13). `linkToken` is the
 * single-use state of this linking flow, valid until `expiresAt` (10 minutes,
 * System Design §6.2), for the signed-in account only. `nonce` is
 * base64url(SHA-256(linkToken)): the web app passes it as the `nonce` of the
 * Google sign-in it starts, so the ID token it gets back is bound to this flow.
 */
export const googleLinkStartResponseSchema = z.object({
  linkToken: z.string().min(1),
  nonce: z.string().min(1),
  expiresAt: z.iso.datetime(),
});
export type GoogleLinkStartResponse = z.infer<typeof googleLinkStartResponseSchema>;

/**
 * `POST /account/google-link/complete` body (B1.13): the link token from
 * `start` and the ID token of the Google sign-in started with its nonce. The
 * response is a `SessionUser`: the session is rotated, so its CSRF token is new.
 */
export const googleLinkCompleteRequestSchema = z.object({
  linkToken: z.string().min(1).max(256),
  idToken: googleIdTokenSchema,
});
export type GoogleLinkCompleteRequest = z.infer<typeof googleLinkCompleteRequestSchema>;
