import { createHash, createHmac } from 'node:crypto';
import type { Environment } from '../config/config.module';

// Emailed token derivation (System Design §6.2, D-21):
//
//   token    = base64url(HMAC-SHA256(K[v], purpose ‖ rowId))   43 characters, no padding
//   verifier = SHA-256(token)                                   of the token's ASCII text
//
// The HMAC input is the purpose name in ASCII, one 0x00 byte, then the row ID as its 16 UUID
// bytes (RFC 9562 network order). The row ID has a fixed length at the end and no purpose name
// contains 0x00, so no two (purpose, row ID) pairs give the same input.
//
// This encoding is permanent: the worker re-derives links from stored rows, so changing it would
// break every token already issued. The known-answer test in emailed-tokens.spec.ts pins it.

/** The validated key ring: keys ordered from the highest version, which is current. */
export type TokenKeyRing = Environment['emailedTokenKeys'];

/** Every purpose a token is derived for; INVITATION is used by invitations, not auth_tokens. */
export type EmailedTokenPurpose =
  'EMAIL_VERIFICATION' | 'PASSWORD_RESET' | 'GOOGLE_LINK' | 'INVITATION';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEPARATOR = Buffer.from([0]);
// 32 HMAC bytes in unpadded base64url.
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;

/**
 * Whether `token` has the form of a derived token. Checked before a presented token is hashed,
 * so text of any other shape is refused without a database read.
 */
export function isEmailedTokenFormat(token: string): boolean {
  return TOKEN_FORMAT.test(token);
}

/** The token for `rowId`, derived with key `version`. Throws if the ring has no such version. */
export function deriveEmailedToken(
  ring: TokenKeyRing,
  version: number,
  purpose: EmailedTokenPurpose,
  rowId: string,
): string {
  const entry = ring.keys.find((candidate) => candidate.version === version);
  if (entry === undefined) {
    throw new Error(`Emailed token key version ${String(version)} is not in the key ring.`);
  }
  if (!UUID.test(rowId)) throw new TypeError('Emailed token row ID is not a UUID.');
  return createHmac('sha256', entry.key)
    .update(Buffer.from(purpose, 'ascii'))
    .update(SEPARATOR)
    .update(Buffer.from(rowId.replaceAll('-', ''), 'hex'))
    .digest('base64url');
}

/** The token derived with the current key, and that key's version (stored on the row). */
export function deriveCurrentEmailedToken(
  ring: TokenKeyRing,
  purpose: EmailedTokenPurpose,
  rowId: string,
): { version: number; token: string } {
  const version = ring.currentVersion;
  return { version, token: deriveEmailedToken(ring, version, purpose, rowId) };
}

/** The stored verifier: SHA-256 of the token's text, 32 bytes. */
export function tokenVerifier(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}
