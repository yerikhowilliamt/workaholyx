import type { ErrorCode, ErrorItem } from '@workaholyx/contracts';

/** A request that failed: refused by the API, answered in a form we do not know, or unanswered. */
export class ApiError extends Error {
  override readonly name = 'ApiError';
  /** The HTTP status; null when no answer arrived. */
  readonly status: number | null;
  /** Null when the answer named no code this version knows; the status then decides. */
  readonly code: ErrorCode | null;
  readonly errors: readonly ErrorItem[];
  /** Seconds to wait before another attempt. */
  readonly retryAfter: number | null;
  /** The `X-Request-Id` of the answer: finds the request in the API's log. */
  readonly requestId: string | null;
  /** Set by `explain`. */
  text: string | undefined;

  /** `cause`: why there was no answer, or what in the answer did not match the contract. */
  constructor(
    status: number | null,
    details: {
      code?: ErrorCode;
      errors?: readonly ErrorItem[];
      retryAfter?: number | null;
      requestId?: string | null;
      cause?: unknown;
    } = {},
  ) {
    super(`The API request failed: ${String(status)} ${details.code ?? ''}`.trimEnd(), {
      cause: details.cause,
    });
    this.status = status;
    this.code = details.code ?? null;
    this.errors = details.errors ?? [];
    this.retryAfter = details.retryAfter ?? null;
    this.requestId = details.requestId ?? null;
  }
}

const GENERIC = 'Something went wrong. Please try again.';

// A code without a text here gets the text of its status.
const BY_CODE: Partial<Record<ErrorCode, string>> = {
  UNAUTHENTICATED: 'You are signed out. Please sign in again.',
  INVALID_CREDENTIALS: 'The email address or the password is not correct.',
  EMAIL_NOT_VERIFIED: 'Verify your email address first.',
  PASSWORD_RESET_REQUIRED: 'You need to set a new password before you can sign in.',
  TOKEN_INVALID: 'This link is no longer valid. Request a new one.',
  EMAIL_ALREADY_REGISTERED: 'An account with this email address already exists.',
  EMAIL_ALREADY_VERIFIED: 'Your email address is already verified.',
  PASSWORD_ALREADY_SET: 'Your account already has a password.',
  PASSWORD_NOT_SET: 'Your account has no password yet.',
  GOOGLE_ALREADY_LINKED: 'Your account is already linked to a Google account.',
  GOOGLE_ACCOUNT_IN_USE: 'This Google account is linked to another account.',
  BOARD_ARCHIVED: 'This board is archived, so it can no longer be changed.',
  CLIENT_OUTDATED: 'A new version is available. Reload the page to continue.',
};

const BY_STATUS: Record<number, string> = {
  400: 'Some of the information is not valid. Check it and try again.',
  401: 'Please sign in again.',
  403: 'You are not allowed to do this.',
  404: 'This could not be found.',
  409: 'This changed in the meantime. Check the current state and try again.',
  413: 'The file is too large.',
  415: 'This type of file is not supported.',
  429: 'Too many attempts. Please try again later.',
  503: 'This is not available right now. Please try again later.',
};

/**
 * Gives a failure the text of its route, where the code means something else than on others:
 *
 *   await request(…).catch(explain({ TOKEN_INVALID: 'This took too long.' }));
 *
 * `unknown` is for a change that can have been made although it failed: without an answer we can
 * read, or with a 500.
 */
export function explain(
  texts: Partial<Record<ErrorCode, string>>,
  unknown?: string,
): (error: unknown) => never {
  return (error) => {
    if (error instanceof ApiError) {
      const { code } = error;
      error.text = code === null || code === 'INTERNAL_ERROR' ? unknown : texts[code];
    }
    throw error;
  };
}

/** What a person reads about a failed request. The API's own `message` is never shown. */
export function errorText(error: unknown): string {
  if (!(error instanceof ApiError)) return GENERIC;
  // Before the text of the route, which cannot know how long to wait.
  if (error.code === 'RATE_LIMITED' && error.retryAfter !== null) {
    const minutes = Math.max(1, Math.ceil(error.retryAfter / 60));
    return `${error.text ?? 'Too many attempts.'} Try again in ${minutes === 1 ? '1 minute' : `${String(minutes)} minutes`}.`;
  }
  if (error.text !== undefined) return error.text;
  if (error.status === null) return 'The server could not be reached. Check your connection.';
  return (error.code && BY_CODE[error.code]) ?? BY_STATUS[error.status] ?? GENERIC;
}
