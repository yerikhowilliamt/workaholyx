import type { ErrorCode } from '@workaholyx/contracts';

interface BusinessError {
  readonly status: number;
  /** Fixed per code: a message never carries a value from the request or the database. */
  readonly message: string;
}

/** The business error codes, each with its HTTP status and fixed message. */
export const BUSINESS_ERRORS = {
  UNAUTHENTICATED: { status: 401, message: 'Sign-in is required.' },
  INVALID_CREDENTIALS: { status: 401, message: 'The email address or password is incorrect.' },
  EMAIL_NOT_VERIFIED: { status: 403, message: 'The email address has not been verified yet.' },
  PASSWORD_RESET_REQUIRED: {
    status: 403,
    message: 'The password must be reset before signing in with it.',
  },
  INVALID_TOKEN: { status: 400, message: 'The link is invalid, expired or already used.' },
  ORIGIN_NOT_ALLOWED: { status: 403, message: 'The request did not come from an allowed origin.' },
  CSRF_TOKEN_INVALID: { status: 403, message: 'The request does not carry a valid CSRF token.' },
  RATE_LIMITED: { status: 429, message: 'Too many requests. Try again later.' },
  GOOGLE_TOKEN_INVALID: { status: 401, message: 'The Google sign-in could not be verified.' },
  GOOGLE_ACCOUNT_LINK_REQUIRED: {
    status: 409,
    message:
      'An account with this email address already exists. Sign in to that account and link Google from its settings.',
  },
  PASSWORD_ALREADY_SET: {
    status: 409,
    message: 'This account already has a password. Use the password change instead.',
  },
  GOOGLE_ALREADY_LINKED: {
    status: 409,
    message: 'This account is already linked to a Google account.',
  },
  GOOGLE_IDENTITY_TAKEN: {
    status: 409,
    message: 'This Google account is already linked to another account.',
  },
} as const satisfies Partial<Record<ErrorCode, BusinessError>>;

export type BusinessErrorCode = keyof typeof BUSINESS_ERRORS;

/**
 * An expected outcome a route reports to the client, turned into the error
 * envelope by `ErrorEnvelopeFilter` with the status and message of its code.
 */
export class ApiError extends Error {
  override readonly name = 'ApiError';

  constructor(readonly code: BusinessErrorCode) {
    super(code);
  }

  get status(): number {
    return BUSINESS_ERRORS[this.code].status;
  }
}
