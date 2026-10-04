// Google ID-token verification on the official library (B1.12, System Design
// §8.1, `google-auth-library`, approved 2026-10-04). `OAuth2Client.verifyIdToken`
// is two steps: fetch Google's signing certificates (cached by the client for
// as long as Google's Cache-Control allows), then
// `verifySignedJwtWithCertsAsync`, which checks the signature, `iat` and `exp`
// (with the library's 300-second clock skew and a lifetime of at most one
// day), the issuer and the audience. This adapter runs the same two steps with
// the certificate source injected, so a test can verify tokens signed by a
// locally generated key through the library's own checks; production uses the
// client's Google certificate fetch. The issuers are the two values Google's
// verification guide allows (the library's default list adds a third).
//
// The library's error messages quote the whole token, so they are never
// logged or rethrown: any verification failure is `undefined`.
import { type Certificates, OAuth2Client, type TokenPayload } from 'google-auth-library';

import {
  type GoogleIdTokenClaims,
  GoogleIdTokenVerifier,
  GoogleSigningKeysUnavailableError,
} from './google-id-token-verifier.js';

/** The `iss` values Google's ID-token verification guide accepts. */
export const GOOGLE_ISSUERS: readonly string[] = Object.freeze([
  'accounts.google.com',
  'https://accounts.google.com',
]);

/** Google's current signing certificates, keyed by `kid`. */
export type GoogleCertificateSource = () => Promise<Certificates>;

export class GoogleAuthIdTokenVerifier extends GoogleIdTokenVerifier {
  private readonly client: OAuth2Client;
  private readonly certificates: GoogleCertificateSource;

  /**
   * @param audience the OAuth client ID (`GOOGLE_CLIENT_ID`).
   * @param certificates for tests only: a source of locally generated keys.
   */
  constructor(
    private readonly audience: string,
    certificates?: GoogleCertificateSource,
  ) {
    super();
    this.client = new OAuth2Client();
    this.certificates =
      certificates ?? (async () => (await this.client.getFederatedSignonCertsAsync()).certs);
  }

  async verify(idToken: string): Promise<GoogleIdTokenClaims | undefined> {
    let certs: Certificates;
    try {
      certs = await this.certificates();
    } catch (error) {
      // The cause may describe the request; the token is not part of it, but
      // only the error's class name is kept, as for post-commit failures.
      const name = error instanceof Error ? error.name : typeof error;
      throw new GoogleSigningKeysUnavailableError(
        `Google signing certificates could not be fetched (${name})`,
      );
    }
    let payload: TokenPayload | undefined;
    try {
      const ticket = await this.client.verifySignedJwtWithCertsAsync(
        idToken,
        certs,
        this.audience,
        [...GOOGLE_ISSUERS],
      );
      payload = ticket.getPayload();
    } catch {
      return undefined;
    }
    return payload === undefined ? undefined : claimsOf(payload);
  }
}

/**
 * The claims Workaholyx needs, or `undefined` when `sub` is missing. A missing
 * `email` is not a verification failure: the subject alone identifies a linked
 * account, and only creating an account needs the address (B1.12).
 */
export function claimsOf(payload: TokenPayload): GoogleIdTokenClaims | undefined {
  const { sub, email } = payload;
  if (typeof sub !== 'string' || sub === '') return undefined;
  return {
    subject: sub,
    email: typeof email === 'string' && email !== '' ? email : undefined,
    emailVerified: payload.email_verified === true,
    name: typeof payload.name === 'string' ? payload.name : undefined,
    hostedDomain: typeof payload.hd === 'string' && payload.hd !== '' ? payload.hd : undefined,
    nonce: typeof payload.nonce === 'string' ? payload.nonce : undefined,
  };
}
