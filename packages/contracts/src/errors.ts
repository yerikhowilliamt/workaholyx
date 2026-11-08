import { z } from 'zod';

/**
 * Stable error codes of the API. They are part of the v1 contract once the API is frozen:
 * adding a code is allowed, renaming or removing one is a contract change.
 */
export const ErrorCode = {
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  EMAIL_NOT_VERIFIED: 'EMAIL_NOT_VERIFIED',
  PASSWORD_RESET_REQUIRED: 'PASSWORD_RESET_REQUIRED',
  TOKEN_INVALID: 'TOKEN_INVALID',
  EMAIL_ALREADY_REGISTERED: 'EMAIL_ALREADY_REGISTERED',
  EMAIL_ALREADY_VERIFIED: 'EMAIL_ALREADY_VERIFIED',
  PASSWORD_ALREADY_SET: 'PASSWORD_ALREADY_SET',
  PASSWORD_NOT_SET: 'PASSWORD_NOT_SET',
  GOOGLE_ALREADY_LINKED: 'GOOGLE_ALREADY_LINKED',
  GOOGLE_ACCOUNT_IN_USE: 'GOOGLE_ACCOUNT_IN_USE',
  RATE_LIMITED: 'RATE_LIMITED',
} as const;

export const errorCodeSchema = z.enum(ErrorCode);

export type ErrorCode = z.infer<typeof errorCodeSchema>;

/** The HTTP status each error code is returned with. */
export const ERROR_HTTP_STATUS = {
  VALIDATION_ERROR: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  INTERNAL_ERROR: 500,
  INVALID_CREDENTIALS: 401,
  EMAIL_NOT_VERIFIED: 403,
  PASSWORD_RESET_REQUIRED: 403,
  TOKEN_INVALID: 400,
  EMAIL_ALREADY_REGISTERED: 409,
  EMAIL_ALREADY_VERIFIED: 409,
  PASSWORD_ALREADY_SET: 409,
  PASSWORD_NOT_SET: 409,
  GOOGLE_ALREADY_LINKED: 409,
  GOOGLE_ACCOUNT_IN_USE: 409,
  RATE_LIMITED: 429,
} as const satisfies Record<ErrorCode, number>;

/**
 * One item of the envelope's `errors` array. `field` is the path of the failed input field,
 * or null when the error does not belong to a field.
 */
export const errorItemSchema = z.strictObject({
  code: errorCodeSchema,
  field: z.string().min(1).nullable(),
  message: z.string().min(1),
});

export type ErrorItem = z.infer<typeof errorItemSchema>;
