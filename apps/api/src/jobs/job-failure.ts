// Retry delay and the sanitized `lastError` of a failed job (B1.3, System
// Design §4.7 "bounded backoff", ERD §2.7 "lastError: sanitized").

/**
 * Delay before the next attempt after `attempt` failed (1-based): `baseMs`
 * doubled per earlier attempt, never above `capMs`. No jitter: one worker
 * process at this scale, and a deterministic delay is testable.
 */
export function retryDelayMs(attempt: number, baseMs: number, capMs: number): number {
  if (!Number.isInteger(attempt) || attempt < 1) throw new RangeError('attempt must be >= 1');
  // 2^30 is far above any cap; stop doubling there so the number stays exact.
  const factor = 2 ** Math.min(attempt - 1, 30);
  return Math.min(capMs, baseMs * factor);
}

export const LAST_ERROR_MAX_LENGTH = 200;

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,79}$/;
const CODE = /^[A-Za-z0-9_]{1,40}$/;

/**
 * What a failed job stores in `last_error`: the error's class name and, when
 * present, a short code (`ECONNREFUSED`, a SQLSTATE, an SMTP response code).
 * Never the message or the stack: a message can quote the payload, an email
 * address or a token (System Design §8.1, §7.4).
 */
export function sanitizeJobError(error: unknown): string {
  if (!(error instanceof Error)) return 'NonError';
  const name = NAME.test(error.name) ? error.name : 'Error';
  const code: unknown = (error as { code?: unknown }).code;
  const codeText =
    typeof code === 'string' && CODE.test(code)
      ? code
      : typeof code === 'number' && Number.isInteger(code)
        ? String(code)
        : undefined;
  const text = codeText === undefined ? name : `${name}: ${codeText}`;
  return text.slice(0, LAST_ERROR_MAX_LENGTH);
}
