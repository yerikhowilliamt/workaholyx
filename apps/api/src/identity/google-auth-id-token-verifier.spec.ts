// B1.12 adapter checks against locally generated keys. Each token is a real
// RS256 JWT signed here with node:crypto and verified by the library's own
// `verifySignedJwtWithCertsAsync`, so these tests prove the signature, issuer,
// audience and time checks as the adapter calls them. Not proven here (manual
// check with the real client ID): fetching Google's certificates
// (`getFederatedSignonCertsAsync`) and the claims of a token Google issues.
import { generateKeyPairSync, type KeyObject, sign } from 'node:crypto';

import { describe, expect, it } from '@jest/globals';

import { FAKE_GOOGLE_CLIENT_ID } from '../testing/environment.js';
import { GOOGLE_ISSUERS, GoogleAuthIdTokenVerifier } from './google-auth-id-token-verifier.js';
import { GoogleSigningKeysUnavailableError } from './google-id-token-verifier.js';

function keyPair(): { privateKey: KeyObject; publicPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { privateKey, publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
}

const KID = 'local-test-key';
const signing = keyPair();
const other = keyPair();

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

interface JwtOptions {
  header?: Record<string, unknown>;
  key?: KeyObject;
}

function jwt(payload: Record<string, unknown>, options: JwtOptions = {}): string {
  const header = { alg: 'RS256', typ: 'JWT', kid: KID, ...options.header };
  const signed = `${encode(header)}.${encode(payload)}`;
  const signature = sign('RSA-SHA256', Buffer.from(signed), options.key ?? signing.privateKey);
  return `${signed}.${signature.toString('base64url')}`;
}

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = nowSeconds();
  return {
    iss: 'https://accounts.google.com',
    aud: FAKE_GOOGLE_CLIENT_ID,
    sub: '109876543210987654321',
    email: 'fake.person@gmail.com',
    email_verified: true,
    name: 'Fake Person',
    iat: now - 10,
    exp: now + 3600,
    ...overrides,
  };
}

const verifier = new GoogleAuthIdTokenVerifier(FAKE_GOOGLE_CLIENT_ID, () =>
  Promise.resolve({ [KID]: signing.publicPem }),
);

describe('GoogleAuthIdTokenVerifier (library checks on locally generated keys)', () => {
  it('returns the claims of a valid token', async () => {
    await expect(
      verifier.verify(jwt(claims({ hd: 'example.test', nonce: 'fake-nonce' }))),
    ).resolves.toEqual({
      subject: '109876543210987654321',
      email: 'fake.person@gmail.com',
      emailVerified: true,
      name: 'Fake Person',
      hostedDomain: 'example.test',
      nonce: 'fake-nonce',
    });
  });

  it('accepts both issuers of Google’s guide and nothing else, not even the library’s third default', async () => {
    expect(GOOGLE_ISSUERS).toEqual(['accounts.google.com', 'https://accounts.google.com']);
    for (const iss of GOOGLE_ISSUERS) {
      await expect(verifier.verify(jwt(claims({ iss })))).resolves.toBeDefined();
    }
    for (const iss of ['googleapis.com', 'https://accounts.google.com.evil.test', '', undefined]) {
      await expect(verifier.verify(jwt(claims({ iss })))).resolves.toBeUndefined();
    }
  });

  it('rejects a token for another audience', async () => {
    for (const aud of ['another-client.apps.googleusercontent.com', '', undefined]) {
      await expect(verifier.verify(jwt(claims({ aud })))).resolves.toBeUndefined();
    }
  });

  it('rejects a signature by another key, an unknown key ID, an edited payload and alg "none"', async () => {
    await expect(
      verifier.verify(jwt(claims(), { key: other.privateKey })),
    ).resolves.toBeUndefined();
    await expect(
      verifier.verify(jwt(claims(), { header: { kid: 'unknown-key' } })),
    ).resolves.toBeUndefined();
    const [header, , signature] = jwt(claims()).split('.');
    const edited = `${header ?? ''}.${encode(claims({ sub: 'someone-else' }))}.${signature ?? ''}`;
    await expect(verifier.verify(edited)).resolves.toBeUndefined();
    const unsigned = `${encode({ alg: 'none', kid: KID })}.${encode(claims())}.`;
    await expect(verifier.verify(unsigned)).resolves.toBeUndefined();
  });

  it('rejects an expired token past the library’s 300-second clock skew, and accepts one inside it', async () => {
    const now = nowSeconds();
    await expect(
      verifier.verify(jwt(claims({ iat: now - 7200, exp: now - 301 }))),
    ).resolves.toBeUndefined();
    // The tolerance is the library's, documented here rather than relied on.
    await expect(
      verifier.verify(jwt(claims({ iat: now - 7200, exp: now - 60 }))),
    ).resolves.toBeDefined();
  });

  it('rejects a token issued in the future, one living longer than a day, and one without times', async () => {
    const now = nowSeconds();
    await expect(
      verifier.verify(jwt(claims({ iat: now + 600, exp: now + 4200 }))),
    ).resolves.toBeUndefined();
    await expect(verifier.verify(jwt(claims({ exp: now + 2 * 86_400 })))).resolves.toBeUndefined();
    await expect(verifier.verify(jwt(claims({ iat: undefined })))).resolves.toBeUndefined();
    await expect(verifier.verify(jwt(claims({ exp: undefined })))).resolves.toBeUndefined();
  });

  it('rejects a valid signature without a subject', async () => {
    for (const missing of [{ sub: undefined }, { sub: '' }]) {
      await expect(verifier.verify(jwt(claims(missing)))).resolves.toBeUndefined();
    }
  });

  // The subject alone identifies a linked account (B1.12 "a known subject
  // signs in"; System Design §8.1), so a missing address is not a verification
  // failure; only creating an account refuses it (google-sign-in.int-spec.ts).
  it('accepts a valid signature without an email address, reporting none', async () => {
    for (const missing of [{ email: undefined }, { email: '' }]) {
      await expect(verifier.verify(jwt(claims(missing)))).resolves.toMatchObject({
        subject: '109876543210987654321',
        email: undefined,
      });
    }
  });

  it('reads email_verified only as the boolean true, and ignores claims of the wrong type', async () => {
    await expect(
      verifier.verify(jwt(claims({ email_verified: 'true', name: 42, hd: '', nonce: 7 }))),
    ).resolves.toMatchObject({
      emailVerified: false,
      name: undefined,
      hostedDomain: undefined,
      nonce: undefined,
    });
    await expect(
      verifier.verify(jwt(claims({ email_verified: undefined, name: undefined }))),
    ).resolves.toMatchObject({ emailVerified: false, name: undefined });
  });

  it('answers garbage with undefined instead of an error that quotes the token', async () => {
    for (const token of ['', 'not-a-jwt', 'a.b.c', `${encode({ kid: KID })}.%%%.x`]) {
      await expect(verifier.verify(token)).resolves.toBeUndefined();
    }
  });

  it('throws a token-free error when the signing keys cannot be fetched', async () => {
    const token = jwt(claims());
    const unavailable = new GoogleAuthIdTokenVerifier(FAKE_GOOGLE_CLIENT_ID, () =>
      Promise.reject(new Error(`network down while checking ${token}`)),
    );
    const error = await unavailable.verify(token).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GoogleSigningKeysUnavailableError);
    expect((error as Error).message).not.toContain(token);
    expect((error as Error).cause).toBeUndefined();
  });
});
