import { randomBytes } from 'node:crypto';
import type { ConfiguredValues } from '../../common/config/configured-values';
import { uuidv7 } from '../../common/ids/uuidv7';
import { tokenVerifier } from '../../common/tokens/emailed-tokens';
import { Prisma } from '../../generated/prisma/client';

// Server-side sessions (ERD Session, System Design 6.2 and 8.1): an opaque 32-byte token that
// lives only in the cookie, stored as its SHA-256 verifier. Plain functions over the caller's
// transaction client; every time is database time (ADR-0001). Locks on the user row for a
// credential change are the caller's.

/** The parts of AppConfig these functions read; an AppConfig is passed as it is. */
export interface SessionConfig {
  readonly values: Pick<ConfiguredValues, 'sessions'>;
}

/** lastSeenAt moves at most once per this interval, so a busy session writes once an hour. */
export const SESSION_TOUCH_INTERVAL_SECONDS = 3_600;

// A session token: 32 random bytes in unpadded base64url. The same check as auth-tokens.ts.
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;

export interface CreatedSession {
  readonly id: string;
  /** Returned once, for the cookie; only its verifier is stored. */
  readonly token: string;
  readonly expiresAt: Date;
}

export interface FoundSession {
  readonly sessionId: string;
  readonly userId: string;
  readonly emailVerified: boolean;
}

/** Creates a session for `userId`: absolute expiry from now(), last seen now(). */
export async function createSession(
  tx: Prisma.TransactionClient,
  config: SessionConfig,
  userId: string,
): Promise<CreatedSession> {
  const id = uuidv7();
  const token = randomBytes(32).toString('base64url');
  const [row] = await tx.$queryRaw<{ expiresAt: Date }[]>`
    INSERT INTO sessions (id, user_id, token_verifier, expires_at, last_seen_at)
    VALUES (${id}::uuid, ${userId}::uuid, ${tokenVerifier(token)},
            now() + ${config.values.sessions.absoluteExpirySeconds}::integer * interval '1 second',
            now())
    RETURNING expires_at AS "expiresAt"`;
  if (row === undefined) throw new Error('Inserting a session returned no row.');
  return { id, token, expiresAt: row.expiresAt };
}

/**
 * The session for `token` when it is not revoked, not past its absolute expiry and not idle
 * for the idle lifetime; null otherwise, a malformed token included (no query is sent).
 */
export async function findSession(
  tx: Prisma.TransactionClient,
  config: SessionConfig,
  token: string,
): Promise<FoundSession | null> {
  if (!TOKEN_FORMAT.test(token)) return null;
  const [row] = await tx.$queryRaw<FoundSession[]>`
    SELECT s.id AS "sessionId", s.user_id AS "userId",
           u.email_verified_at IS NOT NULL AS "emailVerified"
      FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_verifier = ${tokenVerifier(token)}
       AND s.revoked_at IS NULL
       AND s.expires_at > now()
       AND s.last_seen_at > now() - ${config.values.sessions.idleExpirySeconds}::integer * interval '1 second'`;
  return row ?? null;
}

/**
 * Moves lastSeenAt to now() when the session is still valid and was last moved at least
 * SESSION_TOUCH_INTERVAL_SECONDS ago. An idle, expired or revoked session is never revived.
 * Returns whether the row was written.
 */
export async function touchSession(
  tx: Prisma.TransactionClient,
  config: SessionConfig,
  sessionId: string,
): Promise<boolean> {
  const written = await tx.$executeRaw`
    UPDATE sessions SET last_seen_at = now()
     WHERE id = ${sessionId}::uuid
       AND revoked_at IS NULL
       AND expires_at > now()
       AND last_seen_at > now() - ${config.values.sessions.idleExpirySeconds}::integer * interval '1 second'
       AND last_seen_at <= now() - ${SESSION_TOUCH_INTERVAL_SECONDS}::integer * interval '1 second'`;
  return written > 0;
}

/** Revokes one session; an already revoked one keeps its first revocation time (false). */
export async function revokeSession(
  tx: Prisma.TransactionClient,
  sessionId: string,
): Promise<boolean> {
  const written = await tx.$executeRaw`
    UPDATE sessions SET revoked_at = now() WHERE id = ${sessionId}::uuid AND revoked_at IS NULL`;
  return written > 0;
}

/**
 * Revokes every unrevoked session of `userId` except `options.except`: the other sessions for a
 * password change, all of them for a reset. Returns the IDs of the sessions it revoked, for the
 * security journal.
 */
export async function revokeUserSessions(
  tx: Prisma.TransactionClient,
  userId: string,
  options: { readonly except?: string } = {},
): Promise<string[]> {
  const except =
    options.except === undefined ? Prisma.empty : Prisma.sql`AND id <> ${options.except}::uuid`;
  const rows = await tx.$queryRaw<{ id: string }[]>`
    UPDATE sessions SET revoked_at = now()
     WHERE user_id = ${userId}::uuid AND revoked_at IS NULL ${except}
    RETURNING id`;
  return rows.map((row) => row.id);
}
