import type { ErrorCode } from '@workaholyx/contracts';

const errorCodes = new WeakMap<object, ErrorCode>();

/** Records the envelope code of a failed request, for its completion log line. */
export function recordErrorCode(request: object, code: ErrorCode): void {
  errorCodes.set(request, code);
}

export function errorCodeOf(request: object): ErrorCode | undefined {
  return errorCodes.get(request);
}
