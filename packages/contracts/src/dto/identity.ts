import { z } from 'zod';
import { codePointLength, limitedText, TEXT_LIMITS } from '../text.js';

/**
 * Request bodies of the account routes. Every body is a strict object: an unknown key fails.
 * No issue message repeats the input.
 */

/**
 * An email address: trimmed, at most 254 characters, an ASCII address in Zod's email pattern,
 * then lower-cased. The pattern takes letters, digits and `_ ' + -` in dot-separated local-part
 * atoms and a dotted domain whose top-level domain is letters only: no display name, quoted
 * local part, IP literal or Unicode, and a punycode label passes except as the top-level domain.
 * Lower-casing after the format check keeps a character such as the Kelvin sign from becoming an
 * ASCII letter. Registration, sign-in and the reset request use the same rule, so a lookup
 * matches the stored address.
 */
export const emailSchema = z.string().trim().max(254).pipe(z.email().toLowerCase());

/** Password length in Unicode code points, counted after NFKC normalization. */
export const PASSWORD_LENGTH = Object.freeze({ min: 12, max: 128 } as const);

/**
 * A new password: well-formed Unicode text (no lone surrogate) of 12 to 128 code points after
 * NFKC, not trimmed, with no composition rule. The output is the text as typed; password hashing
 * normalizes it again.
 */
export const passwordSchema = z.string().superRefine((password, ctx) => {
  if (!password.isWellFormed()) {
    ctx.addIssue({ code: 'custom', message: 'Password must be valid Unicode text' });
    return;
  }
  const length = codePointLength(password.normalize('NFKC'));
  if (length < PASSWORD_LENGTH.min) {
    ctx.addIssue({
      code: 'too_small',
      origin: 'string',
      minimum: PASSWORD_LENGTH.min,
      inclusive: true,
    });
  } else if (length > PASSWORD_LENGTH.max) {
    ctx.addIssue({
      code: 'too_big',
      origin: 'string',
      maximum: PASSWORD_LENGTH.max,
      inclusive: true,
    });
  }
});

/**
 * A password presented for checking (sign-in, the current password): only a size bound, so a
 * sign-in is never refused by a rule the stored password was not created under. The bound is 1024
 * code points (Zod counts string length in code points, not UTF-16 code units), which holds every
 * valid password: NFKC composes at most about four code points into one.
 */
export const presentedPasswordSchema = z.string().min(1).max(1024);

/** An emailed or Google-link token: 32 HMAC bytes in unpadded base64url, not trimmed. */
export const emailedTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** A Google ID token (JWT). Google's are about 1 to 1.5 KB; the bound limits work before parsing. */
const googleIdTokenSchema = z.string().min(1).max(4096);

/** `POST /auth/register` */
export const registerRequestSchema = z.strictObject({
  name: limitedText(TEXT_LIMITS.userName).min(1),
  email: emailSchema,
  password: passwordSchema,
});
export type RegisterRequest = z.output<typeof registerRequestSchema>;

/** `POST /auth/login` */
export const loginRequestSchema = z.strictObject({
  email: emailSchema,
  password: presentedPasswordSchema,
});
export type LoginRequest = z.output<typeof loginRequestSchema>;

/** `POST /auth/google` and `POST /me/google-link` */
export const googleCredentialRequestSchema = z.strictObject({
  idToken: googleIdTokenSchema,
});
export type GoogleCredentialRequest = z.output<typeof googleCredentialRequestSchema>;

/** `POST /auth/email-verification/confirm` */
export const emailVerificationConfirmRequestSchema = z.strictObject({
  token: emailedTokenSchema,
});
export type EmailVerificationConfirmRequest = z.output<
  typeof emailVerificationConfirmRequestSchema
>;

/** `POST /auth/password-reset` */
export const passwordResetRequestSchema = z.strictObject({
  email: emailSchema,
});
export type PasswordResetRequest = z.output<typeof passwordResetRequestSchema>;

/** `POST /auth/password-reset/confirm` */
export const passwordResetConfirmRequestSchema = z.strictObject({
  token: emailedTokenSchema,
  newPassword: passwordSchema,
});
export type PasswordResetConfirmRequest = z.output<typeof passwordResetConfirmRequestSchema>;

/** `POST /me/password` */
export const addPasswordRequestSchema = z.strictObject({
  newPassword: passwordSchema,
});
export type AddPasswordRequest = z.output<typeof addPasswordRequestSchema>;

/** `PUT /me/password` */
export const changePasswordRequestSchema = z.strictObject({
  currentPassword: presentedPasswordSchema,
  newPassword: passwordSchema,
});
export type ChangePasswordRequest = z.output<typeof changePasswordRequestSchema>;
