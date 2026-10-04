// One `auth_tokens` row (ERD §2.1, System Design §6.2): the token is derived
// from the server key and the row ID (D-21) and only its verifier is stored,
// with the key version and an expiry from the database clock (ADR-0001). For
// the B1.12 and B1.13 flows; registration and reset (B1.6, B1.11) write theirs
// inline.
import { uuidv7 } from '../database/uuidv7.js';
import type { Transaction } from '../database/transaction.js';
import type { AuthTokenPurpose } from '../generated/prisma/client.js';
import { type TokenDerivation, verifierOf } from '../identity/token-derivation.js';

export interface InsertedAuthToken {
  readonly tokenId: string;
  /** The derived token. Returned once to the caller; never stored or logged. */
  readonly token: string;
  readonly expiresAt: Date;
}

export async function insertAuthToken(
  tx: Transaction,
  tokens: TokenDerivation,
  userId: string,
  purpose: AuthTokenPurpose,
  lifetimeMs: number,
): Promise<InsertedAuthToken> {
  const tokenId = uuidv7();
  const keyVersion = tokens.currentKeyVersion;
  const token = tokens.deriveToken(keyVersion, purpose, tokenId);
  const lifetime = `${String(lifetimeMs)} milliseconds`;
  const rows = await tx.db.$queryRaw<{ expires_at: Date }[]>`
    INSERT INTO auth_tokens (id, user_id, purpose, token_verifier, token_key_version, expires_at)
    VALUES (${tokenId}::uuid, ${userId}::uuid, ${purpose}::auth_token_purpose,
            ${verifierOf(token)}, ${keyVersion}, now() + ${lifetime}::interval)
    RETURNING expires_at`;
  const expiresAt = rows[0]?.expires_at;
  if (expiresAt === undefined) throw new Error('The auth token row was not inserted');
  return { tokenId, token, expiresAt };
}
