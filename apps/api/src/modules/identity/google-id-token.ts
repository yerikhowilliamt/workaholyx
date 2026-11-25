import type { Provider } from '@nestjs/common';
import { createRemoteJWKSet, errors, type JWTVerifyGetKey, jwtVerify } from 'jose';

// Verification of a Google ID token (System Design 8.1), as Google documents it: the signature
// against Google's published keys, the issuer, the audience (our client ID) and the expiry.
// `jose` 6 is ESM-only; the compiled CommonJS reaches it through Node's require(esm), as it
// reaches NestJS 12.

/** Google's published signing keys. `jose` caches the set and limits how often it refetches. */
export const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';

/** The two issuer forms Google documents. */
const GOOGLE_ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];

/** Google signs ID tokens with RS256 only. */
const ALGORITHMS = ['RS256'];

/**
 * The Nest token of the key set the verifier reads. Production gets Google's remote set from the
 * provider below; a test overrides this one token with a local set, so no test reaches Google.
 */
export const GOOGLE_KEY_SET = Symbol('GOOGLE_KEY_SET');

/** createRemoteJWKSet fetches nothing until a token is verified. */
export const googleKeySetProvider: Provider = {
  provide: GOOGLE_KEY_SET,
  useFactory: (): JWTVerifyGetKey => createRemoteJWKSet(new URL(GOOGLE_JWKS_URL)),
};

export interface GoogleClaims {
  readonly sub: string;
  readonly email: string | null;
  /** True only for the boolean `true`. */
  readonly emailVerified: boolean;
  /** The hosted-domain claim of a Google Workspace account. */
  readonly hd: string | null;
  readonly name: string | null;
  readonly nonce: string | null;
}

export interface VerifyOptions {
  readonly keySet: JWTVerifyGetKey;
  readonly clientId: string;
  /**
   * `required`: the token must carry a nonce (linking; the caller matches it to its link token).
   * `ignored`: sign-in, whose tokens may carry one.
   */
  readonly nonce: 'required' | 'ignored';
}

// Failures of Google's key endpoint, not of the token: a timeout, a response that is not 200, a
// key set that is not valid (and a network error, which is not a JOSEError at all).
const KEY_SET_FAILURE_CODES: ReadonlySet<string> = new Set([
  errors.JOSEError.code,
  errors.JWKSTimeout.code,
  errors.JWKSInvalid.code,
  errors.JWKInvalid.code,
]);

const text = (claim: unknown): string | null =>
  typeof claim === 'string' && claim !== '' ? claim : null;

/**
 * The claims of a valid token, or null for any invalid one: every failure has the same result,
 * and nothing is logged here, so no token or claim text can leak. An unreachable key endpoint
 * throws, because it is not the caller's credential that failed.
 */
export async function verifyGoogleIdToken(
  idToken: string,
  { keySet, clientId, nonce }: VerifyOptions,
): Promise<GoogleClaims | null> {
  try {
    const { payload } = await jwtVerify(idToken, keySet, {
      issuer: GOOGLE_ISSUERS,
      audience: clientId,
      algorithms: ALGORITHMS,
      requiredClaims: ['exp', 'sub'],
      clockTolerance: 0,
    });
    const sub = text(payload.sub);
    const tokenNonce = text(payload.nonce);
    // `jose` also accepts an `aud` list that contains our client ID; Google's tokens carry one
    // string, and the rule is that it equals our client ID.
    if (payload.aud !== clientId) return null;
    if (sub === null || (nonce === 'required' && tokenNonce === null)) return null;
    return {
      sub,
      email: text(payload.email),
      emailVerified: payload.email_verified === true,
      hd: text(payload.hd),
      name: text(payload.name),
      nonce: tokenNonce,
    };
  } catch (error) {
    if (error instanceof errors.JOSEError && !KEY_SET_FAILURE_CODES.has(error.code)) return null;
    throw error;
  }
}
