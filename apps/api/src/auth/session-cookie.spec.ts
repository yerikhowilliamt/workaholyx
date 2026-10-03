import { createHash } from 'node:crypto';

import { describe, expect, it } from '@jest/globals';

import {
  newSessionSecret,
  readSessionCookie,
  SESSION_COOKIE_NAME,
  sessionVerifierOf,
} from './session-cookie.js';

describe('readSessionCookie', () => {
  const value = 'A'.repeat(43);

  it('finds the session cookie among others', () => {
    expect(readSessionCookie(`theme=dark; ${SESSION_COOKIE_NAME}=${value}; lang=id`)).toBe(value);
    expect(readSessionCookie(`${SESSION_COOKIE_NAME}=${value}`)).toBe(value);
  });

  it('returns undefined when the cookie is absent, nameless or only a prefix of the name', () => {
    expect(readSessionCookie(undefined)).toBeUndefined();
    expect(readSessionCookie('')).toBeUndefined();
    expect(readSessionCookie('theme=dark; garbage')).toBeUndefined();
    expect(readSessionCookie(`${SESSION_COOKIE_NAME}x=${value}`)).toBeUndefined();
    expect(readSessionCookie(`workaholyx_session=${value}`)).toBeUndefined();
  });

  it('returns undefined when the cookie is sent twice (ambiguous)', () => {
    expect(
      readSessionCookie(
        `${SESSION_COOKIE_NAME}=${value}; ${SESSION_COOKIE_NAME}=${'B'.repeat(43)}`,
      ),
    ).toBeUndefined();
  });
});

describe('session secrets', () => {
  it('are 256-bit, unpadded base64url, and different every time', () => {
    const secrets = new Set(Array.from({ length: 50 }, () => newSessionSecret()));
    expect(secrets.size).toBe(50);
    for (const secret of secrets) {
      expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(Buffer.from(secret, 'base64url')).toHaveLength(32);
    }
  });

  it('verify to SHA-256 of the 32 secret bytes', () => {
    const secret = newSessionSecret();
    const expected = createHash('sha256').update(Buffer.from(secret, 'base64url')).digest();
    expect(sessionVerifierOf(secret)?.equals(expected)).toBe(true);
  });

  it('give no verifier for anything that is not a well-formed secret', () => {
    for (const bad of [
      undefined,
      '',
      'short',
      'A'.repeat(42),
      'A'.repeat(44),
      `${'A'.repeat(42)}=`,
      `${'A'.repeat(42)}+`,
    ]) {
      expect(sessionVerifierOf(bad)).toBeUndefined();
    }
  });
});
