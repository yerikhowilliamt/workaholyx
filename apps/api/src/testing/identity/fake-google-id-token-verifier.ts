// Test-only Google ID-token verifier (B1.12): the integration tests sign in
// with tokens this fake issues instead of real Google tokens. `issue` returns an
// opaque token string that `verify` answers with the given claims; any other
// string is an invalid token. The real adapter's checks are proven separately
// against locally generated keys (`google-auth-id-token-verifier.spec.ts`).
import { randomBytes } from 'node:crypto';

import {
  type GoogleIdTokenClaims,
  GoogleIdTokenVerifier,
} from '../../identity/google-id-token-verifier.js';

export interface FakeClaims {
  readonly subject: string;
  /** Omit for a token without an `email` claim. */
  readonly email?: string;
  readonly emailVerified?: boolean;
  readonly name?: string;
  readonly hostedDomain?: string;
  readonly nonce?: string;
}

export class FakeGoogleIdTokenVerifier extends GoogleIdTokenVerifier {
  private readonly issued = new Map<string, GoogleIdTokenClaims>();
  /** Every token passed to `verify`, in order. */
  readonly verified: string[] = [];

  /** A new token for `claims`; `emailVerified` defaults to `true`. */
  issue(claims: FakeClaims): string {
    const token = `fake-google-id-token.${randomBytes(18).toString('base64url')}`;
    this.issued.set(token, {
      subject: claims.subject,
      email: claims.email,
      emailVerified: claims.emailVerified ?? true,
      name: claims.name,
      hostedDomain: claims.hostedDomain,
      nonce: claims.nonce,
    });
    return token;
  }

  verify(idToken: string): Promise<GoogleIdTokenClaims | undefined> {
    this.verified.push(idToken);
    return Promise.resolve(this.issued.get(idToken));
  }
}
