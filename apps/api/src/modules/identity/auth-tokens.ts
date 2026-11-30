import type { Environment } from '../../common/config/config.module';
import type { ConfiguredValues } from '../../common/config/configured-values';
import { uuidv7 } from '../../common/ids/uuidv7';
import { deriveCurrentEmailedToken, tokenVerifier } from '../../common/tokens/emailed-tokens';
import { Prisma } from '../../generated/prisma/client';

// Auth tokens (ERD AuthToken): purpose-bound, expiring, single-use, stored only as verifiers.
// Plain functions over the caller's transaction client. Times are database time (ADR-0001):
// expiry is set and checked with now(), never with the application's clock.

/** The parts of AppConfig these functions read; an AppConfig is passed as it is. */
export interface AuthTokenConfig {
  readonly env: Pick<Environment, 'emailedTokenKeys'>;
  readonly values: Pick<ConfiguredValues, 'tokens'>;
}

/** Purposes whose token reaches the user only by email, re-derived by the worker. */
export type EmailedAuthTokenPurpose = 'EMAIL_VERIFICATION' | 'PASSWORD_RESET';
export type AuthTokenPurpose = EmailedAuthTokenPurpose | 'GOOGLE_LINK';

export interface IssuedAuthToken {
  readonly id: string;
  readonly expiresAt: Date;
}

export interface IssuedGoogleLinkToken extends IssuedAuthToken {
  /** The Google nonce of the linking attempt. */
  readonly token: string;
}

// A derived token: 32 HMAC bytes in unpadded base64url.
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;

function lifetimeSeconds(config: AuthTokenConfig, purpose: AuthTokenPurpose): number {
  const { tokens } = config.values;
  switch (purpose) {
    case 'EMAIL_VERIFICATION':
      return tokens.emailVerificationSeconds;
    case 'PASSWORD_RESET':
      return tokens.passwordResetSeconds;
    case 'GOOGLE_LINK':
      return tokens.googleLinkStateSeconds;
  }
}

/**
 * Inserts a token row for `userId` with the current key version and the purpose's lifetime.
 * Earlier rows are left as they are: they stay valid until they expire or are consumed.
 * Only a GOOGLE_LINK token is returned; an emailed token is re-derived by the worker.
 */
export function issueAuthToken(
  tx: Prisma.TransactionClient,
  config: AuthTokenConfig,
  userId: string,
  purpose: 'GOOGLE_LINK',
): Promise<IssuedGoogleLinkToken>;
export function issueAuthToken(
  tx: Prisma.TransactionClient,
  config: AuthTokenConfig,
  userId: string,
  purpose: EmailedAuthTokenPurpose,
): Promise<IssuedAuthToken>;
export async function issueAuthToken(
  tx: Prisma.TransactionClient,
  config: AuthTokenConfig,
  userId: string,
  purpose: AuthTokenPurpose,
): Promise<IssuedAuthToken | IssuedGoogleLinkToken> {
  const id = uuidv7();
  const { version, token } = deriveCurrentEmailedToken(config.env.emailedTokenKeys, purpose, id);
  const [row] = await tx.$queryRaw<{ expiresAt: Date }[]>`
    INSERT INTO auth_tokens (id, user_id, purpose, token_verifier, token_key_version, expires_at)
    VALUES (${id}::uuid, ${userId}::uuid, ${purpose}::auth_token_purpose, ${tokenVerifier(token)},
            ${version}, now() + ${lifetimeSeconds(config, purpose)}::integer * interval '1 second')
    RETURNING expires_at AS "expiresAt"`;
  if (row === undefined) throw new Error('Inserting an auth token returned no row.');
  return purpose === 'GOOGLE_LINK'
    ? { id, expiresAt: row.expiresAt, token }
    : { id, expiresAt: row.expiresAt };
}

/**
 * Consumes a token with one conditional UPDATE: it must match the verifier and purpose, be
 * unconsumed and unexpired, and for GOOGLE_LINK belong to `userId`. Returns the token's user
 * ID, or null for anything else, a malformed token included. A concurrent consumer of the
 * same row waits for this transaction and then finds it consumed (READ COMMITTED).
 */
export function consumeAuthToken(
  tx: Prisma.TransactionClient,
  token: string,
  purpose: 'GOOGLE_LINK',
  userId: string,
): Promise<string | null>;
export function consumeAuthToken(
  tx: Prisma.TransactionClient,
  token: string,
  purpose: EmailedAuthTokenPurpose,
): Promise<string | null>;
export async function consumeAuthToken(
  tx: Prisma.TransactionClient,
  token: string,
  purpose: AuthTokenPurpose,
  userId?: string,
): Promise<string | null> {
  if (!TOKEN_FORMAT.test(token)) return null;
  const owner = userId === undefined ? Prisma.empty : Prisma.sql`AND user_id = ${userId}::uuid`;
  const [row] = await tx.$queryRaw<{ userId: string }[]>`
    UPDATE auth_tokens SET consumed_at = now()
     WHERE token_verifier = ${tokenVerifier(token)}
       AND purpose = ${purpose}::auth_token_purpose
       AND consumed_at IS NULL
       AND expires_at > now()
       ${owner}
    RETURNING user_id AS "userId"`;
  return row?.userId ?? null;
}
