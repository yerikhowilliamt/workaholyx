import { createHmac } from 'node:crypto';

import { describe, expect, it } from '@jest/globals';

import type { AuthTokenKeySet } from '../config/environment.js';
import { uuidv7 } from '../database/uuidv7.js';
import { deriveTokenWith } from '../identity/token-derivation.js';
import { FAKE_TOKEN_KEY_V1, FAKE_TOKEN_KEY_V2, testTokenKeys } from '../testing/environment.js';
import { csrfTokenMatches, deriveCsrfToken } from './csrf-token.js';

const KEY_V1 = Buffer.from(FAKE_TOKEN_KEY_V1, 'base64url');
const KEY_V2 = Buffer.from(FAKE_TOKEN_KEY_V2, 'base64url');

function keySet(currentVersion: number, entries: [number, Buffer][]): AuthTokenKeySet {
  return { currentVersion, keys: new Map(entries) };
}

describe('the CSRF token (B1.9)', () => {
  it('is base64url(HMAC-SHA256(K[v], "CSRF" ‖ sessionId))', () => {
    const sessionId = uuidv7();
    const expected = createHmac('sha256', KEY_V1)
      .update(`CSRF${sessionId}`, 'utf8')
      .digest('base64url');
    expect(deriveCsrfToken(testTokenKeys(), 1, sessionId)).toBe(expected);
    expect(expected).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('never equals an emailed token derived for the same ID (purpose label)', () => {
    const id = uuidv7();
    const csrf = deriveCsrfToken(testTokenKeys(), 1, id);
    for (const purpose of ['EMAIL_VERIFICATION', 'PASSWORD_RESET', 'GOOGLE_LINK'] as const) {
      expect(deriveTokenWith(testTokenKeys(), 1, purpose, id)).not.toBe(csrf);
    }
  });

  it('matches only the session it was derived for', () => {
    const a = uuidv7();
    const b = uuidv7();
    const token = deriveCsrfToken(testTokenKeys(), 1, a);
    expect(csrfTokenMatches(testTokenKeys(), a, token)).toBe(true);
    expect(csrfTokenMatches(testTokenKeys(), b, token)).toBe(false);
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['a repeated header', ['x', 'y']],
    ['one character short', 'A'.repeat(42)],
    ['the right length but wrong', 'A'.repeat(43)],
  ])('rejects a presented value that is %s', (_name, presented) => {
    expect(csrfTokenMatches(testTokenKeys(), uuidv7(), presented)).toBe(false);
  });

  it('accepts a token of every key version still configured, and not of a removed one', () => {
    const sessionId = uuidv7();
    const old = deriveCsrfToken(keySet(1, [[1, KEY_V1]]), 1, sessionId);
    const rotated = keySet(2, [
      [1, KEY_V1],
      [2, KEY_V2],
    ]);
    const current = deriveCsrfToken(rotated, 2, sessionId);
    expect(current).not.toBe(old);
    expect(csrfTokenMatches(rotated, sessionId, old)).toBe(true);
    expect(csrfTokenMatches(rotated, sessionId, current)).toBe(true);
    expect(csrfTokenMatches(keySet(2, [[2, KEY_V2]]), sessionId, old)).toBe(false);
  });

  it('refuses a session ID that is not a canonical UUID', () => {
    expect(() => deriveCsrfToken(testTokenKeys(), 1, uuidv7().toUpperCase())).toThrow(TypeError);
  });
});
