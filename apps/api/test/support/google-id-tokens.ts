// Google ID tokens for tests: signed with a local RSA key whose public half is served as a local
// key set, in-process (createLocalJWKSet) or by a server on 127.0.0.1. Nothing here reaches
// Google. Every key, subject and address is obviously fake.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  importJWK,
  type JSONWebKeySet,
  type JWK,
  type JWTVerifyGetKey,
  SignJWT,
} from 'jose';
import { uuidv7 } from '../../src/common/ids/uuidv7';

/** A client ID in the shape the configuration accepts. */
export const GOOGLE_CLIENT_ID = '123456789012-fakeclientid0000.apps.googleusercontent.com';
export const OTHER_CLIENT_ID = '210987654321-otherclientid0000.apps.googleusercontent.com';

const KNOWN_KID = 'fake-google-key-1';
const UNKNOWN_KID = 'fake-google-key-unknown';

interface TestKey {
  readonly kid: string;
  readonly privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
  readonly publicJwk: JWK;
}

async function makeKey(kid: string): Promise<TestKey> {
  const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
  return { kid, privateKey, publicJwk: { ...(await exportJWK(publicKey)), kid, alg: 'RS256' } };
}

let keys: Promise<{ known: TestKey; unknown: TestKey }> | undefined;

/** The key the key set holds, and a second one it does not; created once per Jest worker. */
function testKeys(): Promise<{ known: TestKey; unknown: TestKey }> {
  keys ??= Promise.all([makeKey(KNOWN_KID), makeKey(UNKNOWN_KID)]).then(([known, unknown]) => ({
    known,
    unknown,
  }));
  return keys;
}

/** Google's keys carry `alg`; `withAlg: false` leaves it out, so the token's own `alg` decides. */
async function keySetJson(withAlg = true): Promise<JSONWebKeySet> {
  const jwk = (await testKeys()).known.publicJwk;
  return {
    keys: [
      withAlg ? jwk : Object.fromEntries(Object.entries(jwk).filter(([name]) => name !== 'alg')),
    ],
  };
}

/** The key set Google would publish for these tests, as `jose` reads a local one. */
export async function localGoogleKeySet(withAlg = true): Promise<JWTVerifyGetKey> {
  return createLocalJWKSet(await keySetJson(withAlg));
}

export interface GoogleClaimOverrides {
  readonly sub?: string;
  readonly email?: string;
  readonly email_verified?: boolean | string;
  readonly hd?: string;
  readonly name?: string;
  readonly nonce?: string;
  readonly iss?: string;
  readonly aud?: string | readonly string[];
  /** Seconds from now; negative for an expired token. */
  readonly expiresIn?: number;
  /** Claims to leave out of the token. */
  readonly omit?: readonly string[];
}

/**
 * `rs384`: the key in the key set, used for RS384 (valid, but not the algorithm Google uses).
 * `known`: signed with the key in the key set. `forged`: signed with another key under the known
 * key ID, so the signature does not verify. `unknown`: signed under a key ID the set lacks.
 */
export type SigningKey = 'known' | 'forged' | 'unknown' | 'rs384';

/** A fresh subject, obviously fake. */
export const fakeSubject = (): string => `fake-google-sub-${uuidv7()}`;

function payloadOf(claims: GoogleClaimOverrides): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = {
    iss: 'https://accounts.google.com',
    aud: GOOGLE_CLIENT_ID,
    sub: fakeSubject(),
    iat: now,
    exp: now + (claims.expiresIn ?? 3600),
    email_verified: true,
  };
  const { omit = [], ...given } = claims;
  const merged = { ...payload, ...given };
  // `expiresIn` only sets `exp` above; it is not a claim.
  return Object.fromEntries(
    Object.entries(merged).filter(([name]) => name !== 'expiresIn' && !omit.includes(name)),
  );
}

/** A signed Google ID token with the given claims over fake defaults. */
export async function signGoogleIdToken(
  claims: GoogleClaimOverrides = {},
  signWith: SigningKey = 'known',
): Promise<string> {
  const { known, unknown } = await testKeys();
  const kid = signWith === 'unknown' ? UNKNOWN_KID : KNOWN_KID;
  if (signWith === 'rs384') {
    const key = await importJWK(await exportJWK(known.privateKey), 'RS384');
    return new SignJWT(payloadOf(claims))
      .setProtectedHeader({ alg: 'RS384', kid, typ: 'JWT' })
      .sign(key);
  }
  const key = signWith === 'known' ? known : unknown;
  return new SignJWT(payloadOf(claims))
    .setProtectedHeader({ alg: 'RS256', kid, typ: 'JWT' })
    .sign(key.privateKey);
}

/** A token with `alg: none` and no signature, assembled by hand. */
export function unsignedGoogleIdToken(claims: GoogleClaimOverrides = {}): string {
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none', typ: 'JWT' })}.${part(payloadOf(claims))}.`;
}

export interface KeySetServer {
  readonly url: URL;
  readonly requests: () => number;
  readonly close: () => Promise<void>;
}

/**
 * How the key endpoint behaves: `200` serves the key set, `500` is an outage, `invalid` answers
 * 200 with a body that is not a key set, `hang` accepts the request and never answers.
 */
export type KeyEndpoint = 200 | 500 | 'invalid' | 'hang';

/** Serves the key set over HTTP on 127.0.0.1, or fails the way `behavior` says. */
export async function serveGoogleKeySet(behavior: KeyEndpoint = 200): Promise<KeySetServer> {
  const body = JSON.stringify(await keySetJson());
  let served = 0;
  const server: Server = createServer((_request, response) => {
    served += 1;
    if (behavior === 'hang') return;
    response.writeHead(behavior === 500 ? 500 : 200, { 'content-type': 'application/json' });
    response.end(behavior === 200 ? body : '{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: new URL(`http://127.0.0.1:${String(port)}/certs`),
    requests: () => served,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}
