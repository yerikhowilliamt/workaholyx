import { createHash } from 'node:crypto';

import { describe, expect, it } from '@jest/globals';

import type { AuthTokenKeySet } from '../config/environment.js';
import { FAKE_TOKEN_KEY_V1, FAKE_TOKEN_KEY_V2 } from '../testing/environment.js';
import {
  deriveTokenWith,
  UnknownTokenKeyVersionError,
  verifierOf,
  verifiersEqual,
} from './token-derivation.js';

const KEYS: AuthTokenKeySet = {
  currentVersion: 2,
  keys: new Map([
    [1, Buffer.from(FAKE_TOKEN_KEY_V1, 'base64url')],
    [2, Buffer.from(FAKE_TOKEN_KEY_V2, 'base64url')],
  ]),
};
const ROW = '0199a000-0000-7000-8000-000000000001';
const OTHER_ROW = '0199a000-0000-7000-8000-000000000002';

describe('deriveToken (System Design §6.2, D-21)', () => {
  it('matches a vector computed independently with OpenSSL', () => {
    // printf 'EMAIL_VERIFICATION0199a000-0000-7000-8000-000000000001' |
    //   openssl dgst -sha256 -hmac 'fake-test-only-key-not-a-secret-1' -binary | base64url
    expect(deriveTokenWith(KEYS, 1, 'EMAIL_VERIFICATION', ROW)).toBe(
      'UodrcjH22OjnBbn4kKdEGnmr7zeHPw6GHfYkd-4jQfU',
    );
  });

  it('is deterministic: the same row always gives the same token', () => {
    const tokens = new Set(
      Array.from({ length: 5 }, () => deriveTokenWith(KEYS, 2, 'PASSWORD_RESET', ROW)),
    );
    expect(tokens.size).toBe(1);
  });

  it('changes with the key version, the purpose and the row ID', () => {
    const base = deriveTokenWith(KEYS, 1, 'EMAIL_VERIFICATION', ROW);

    expect(deriveTokenWith(KEYS, 2, 'EMAIL_VERIFICATION', ROW)).not.toBe(base);
    expect(deriveTokenWith(KEYS, 1, 'PASSWORD_RESET', ROW)).not.toBe(base);
    expect(deriveTokenWith(KEYS, 1, 'GOOGLE_LINK', ROW)).not.toBe(base);
    expect(deriveTokenWith(KEYS, 1, 'EMAIL_VERIFICATION', OTHER_ROW)).not.toBe(base);
  });

  it('is unpadded base64url of 32 bytes', () => {
    const token = deriveTokenWith(KEYS, 1, 'EMAIL_VERIFICATION', ROW);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);
  });

  it('fails for a key version that is not configured', () => {
    expect(() => deriveTokenWith(KEYS, 3, 'EMAIL_VERIFICATION', ROW)).toThrow(
      UnknownTokenKeyVersionError,
    );
  });

  it('accepts only a canonical lowercase row UUID', () => {
    expect(() => deriveTokenWith(KEYS, 1, 'EMAIL_VERIFICATION', ROW.toUpperCase())).toThrow(
      TypeError,
    );
  });
});

describe('verifierOf', () => {
  it('is the SHA-256 of the token, the value a stored row holds', () => {
    const token = deriveTokenWith(KEYS, 1, 'EMAIL_VERIFICATION', ROW);
    const verifier = verifierOf(token);

    // printf '<token>' | openssl dgst -sha256
    expect(verifier.toString('hex')).toBe(
      '8b2eb8ad938c82d1fa97cb6d43323ac648b1b0a5682d09f0ae660252e9695a4d',
    );
    expect(verifier).toEqual(createHash('sha256').update(token).digest());
    expect(verifier).toHaveLength(32);
  });
});

describe('verifiersEqual', () => {
  const verifier = verifierOf('token-a');

  it('is true for equal bytes and false for different bytes', () => {
    expect(verifiersEqual(verifier, verifierOf('token-a'))).toBe(true);
    expect(verifiersEqual(verifier, verifierOf('token-b'))).toBe(false);
  });

  it('is false, without throwing, for different lengths', () => {
    expect(verifiersEqual(verifier, verifier.subarray(0, 31))).toBe(false);
    expect(verifiersEqual(verifier, new Uint8Array(0))).toBe(false);
  });
});
