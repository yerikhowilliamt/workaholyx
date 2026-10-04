/**
 * The claims of a verified Google ID token that Workaholyx uses (B1.12,
 * System Design §8.1). `subject` is the stable Google account ID; the email
 * address only seeds a new account and is never used to match one (PRD AC-31).
 */
export interface GoogleIdTokenClaims {
  /** The `sub` claim. */
  readonly subject: string;
  /**
   * The `email` claim as Google sent it (not yet trimmed or bounded), if it is
   * a non-empty string. Needed only to create an account: a linked subject
   * signs in without it.
   */
  readonly email: string | undefined;
  /** The `email_verified` claim: `true` only when Google sent the boolean `true`. */
  readonly emailVerified: boolean;
  /** The `name` claim, if Google sent a string. */
  readonly name: string | undefined;
  /** The `hd` claim (the Google Workspace domain), if Google sent a string. */
  readonly hostedDomain: string | undefined;
  /** The `nonce` claim, if the sign-in that produced the token passed one. */
  readonly nonce: string | undefined;
}

/**
 * Google ID-token verification port (B1.12, System Design §8.1). `verify`
 * checks the signature against Google's signing keys, the issuer, the audience
 * (`GOOGLE_CLIENT_ID`) and the expiry, and that the subject is present.
 * Injected by this class as its token; the adapter on the official library is
 * `GoogleAuthIdTokenVerifier`, tests use `FakeGoogleIdTokenVerifier`.
 */
export abstract class GoogleIdTokenVerifier {
  /**
   * The claims of `idToken`, or `undefined` when it is not a valid Google ID
   * token for this application. Never throws for a bad token, and never puts
   * the token into an error or a log line. Throws only when Google's signing
   * keys cannot be obtained (a server error, not the client's fault).
   */
  abstract verify(idToken: string): Promise<GoogleIdTokenClaims | undefined>;
}

/** Google's signing keys could not be fetched; the message carries no token. */
export class GoogleSigningKeysUnavailableError extends Error {
  override readonly name = 'GoogleSigningKeysUnavailableError';
}
