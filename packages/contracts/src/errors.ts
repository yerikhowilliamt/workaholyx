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
