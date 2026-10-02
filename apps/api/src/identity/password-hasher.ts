/**
 * Password hashing port (System Design §8.1). The value `hash` returns is what
 * `password_credentials.password_hash` stores: an encoded hash that carries its
 * own algorithm and parameters (ERD §2.1). Injected by this class as its token;
 * the Argon2id implementation is `Argon2PasswordHasher`.
 */
export abstract class PasswordHasher {
  /** Hashes a password with a fresh random salt and the current parameters. */
  abstract hash(password: string): Promise<string>;

  /**
   * True only when `password` matches `encodedHash`. A malformed, foreign or
   * oversized hash is `false`, never an exception, so a damaged row reads as a
   * failed sign-in rather than a server error.
   */
  abstract verify(password: string, encodedHash: string): Promise<boolean>;

  /**
   * True when `encodedHash` was not made with the current parameters (weaker,
   * different or unreadable). Called after a successful `verify`, so the caller
   * still has the password to store a fresh hash.
   */
  abstract needsRehash(encodedHash: string): boolean;
}
