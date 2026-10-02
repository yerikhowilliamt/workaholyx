import { describe, expect, it } from '@jest/globals';

import { LAST_ERROR_MAX_LENGTH, retryDelayMs, sanitizeJobError } from './job-failure.js';

describe('retryDelayMs', () => {
  it('doubles from the base per attempt and stops at the cap', () => {
    const delays = [1, 2, 3, 4, 5, 6].map((attempt) => retryDelayMs(attempt, 1_000, 5_000));
    expect(delays).toEqual([1_000, 2_000, 4_000, 5_000, 5_000, 5_000]);
  });

  it('stays at the cap for very large attempt numbers', () => {
    expect(retryDelayMs(10_000, 10_000, 900_000)).toBe(900_000);
  });

  it('rejects an attempt below 1', () => {
    expect(() => retryDelayMs(0, 1_000, 5_000)).toThrow(RangeError);
  });
});

describe('sanitizeJobError', () => {
  it('keeps the class name and drops the message and the stack', () => {
    const error = new TypeError('payload {"tokenId":"abc"} and someone@example.test');
    const stored = sanitizeJobError(error);

    expect(stored).toBe('TypeError');
    expect(stored).not.toContain('abc');
    expect(stored).not.toContain('@');
    expect(stored).not.toContain(' at ');
  });

  it('adds a short code when the error carries one', () => {
    const network = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1025'), {
      code: 'ECONNREFUSED',
    });
    const smtp = Object.assign(new Error('550 mailbox someone@example.test unavailable'), {
      code: 'EENVELOPE',
      responseCode: 550,
    });

    expect(sanitizeJobError(network)).toBe('Error: ECONNREFUSED');
    expect(sanitizeJobError(smtp)).toBe('Error: EENVELOPE');
  });

  it('drops a code or name that is not a short identifier', () => {
    const odd = Object.assign(new Error('x'), { code: 'not a code: someone@example.test' });
    odd.name = 'Name with spaces someone@example.test';

    expect(sanitizeJobError(odd)).toBe('Error');
  });

  it('records a thrown non-Error without its value', () => {
    expect(sanitizeJobError('a thrown string with a token')).toBe('NonError');
    expect(sanitizeJobError({ token: 'abc' })).toBe('NonError');
  });

  it('never exceeds the length limit', () => {
    const long = new Error('x');
    long.name = `E${'x'.repeat(79)}`;
    (long as Error & { code: string }).code = 'C'.repeat(40);

    expect(sanitizeJobError(long).length).toBeLessThanOrEqual(LAST_ERROR_MAX_LENGTH);
  });
});
