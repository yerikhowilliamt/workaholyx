// Server-side sessions (B1.8, System Design §8.1, §6.2, ERD §2.1). The cookie
// carries a random 256-bit secret; the row stores only SHA-256 of it. A session
// is valid while it is not revoked, its absolute expiry (30 days from sign-in)
// has not passed and it was seen within the idle expiry (7 days). `last_seen_at`
// is rewritten at most once per throttle interval (a tuning value). Every
// revocation publishes SESSION_REVOKED after commit (B1.7). All times are the
// database clock (ADR-0001).
import { Inject, Injectable } from '@nestjs/common';

import { CONFIGURED_VALUES, TUNING_VALUES } from '../config/config.module.js';
import type { ConfiguredValues } from '../config/configured-values.js';
import type { TuningValues } from '../config/tuning-values.js';
import { PRISMA_CLIENT } from '../database/database.module.js';
import type { PrismaClient } from '../database/prisma-client.js';
import {
  runInTransaction,
  type Transaction,
  type TransactionOptions,
} from '../database/transaction.js';
import { uuidv7 } from '../database/uuidv7.js';
import { SecurityEvents } from '../security-events/security-events.service.js';
import { newSessionSecret, sessionVerifierOf } from './session-cookie.js';

/** The signed-in identity of a request. A session proves identity only (ERD §2.1). */
export interface SessionContext {
  readonly sessionId: string;
  readonly userId: string;
}

export interface CreatedSession {
  readonly sessionId: string;
  /** The cookie value. Returned once, never stored or logged. */
  readonly secret: string;
}

/** An interval literal for `::interval`, bound as a parameter. */
function interval(ms: number): string {
  return `${String(ms)} milliseconds`;
}

interface RevokedRow {
  id: string;
  user_id: string;
  revoked_at: Date;
}

@Injectable()
export class SessionService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly db: PrismaClient,
    @Inject(CONFIGURED_VALUES) private readonly configured: ConfiguredValues,
    @Inject(TUNING_VALUES) private readonly tuning: TuningValues,
    private readonly securityEvents: SecurityEvents,
  ) {}

  /** Cookie lifetime: the absolute expiry. */
  get cookieMaxAgeMs(): number {
    return this.configured.sessions.absoluteExpiryMs;
  }

  /** Inserts a new session in `tx`, with a new identifier and a new secret (sign-in rotation, §6.2). */
  async create(tx: Transaction, userId: string): Promise<CreatedSession> {
    const sessionId = uuidv7();
    const secret = newSessionSecret();
    const verifier = sessionVerifierOf(secret);
    if (verifier === undefined) throw new Error('A new session secret is malformed');
    await tx.db.$executeRaw`
      INSERT INTO sessions (id, user_id, token_verifier, expires_at, last_seen_at)
      VALUES (${sessionId}::uuid, ${userId}::uuid, ${verifier},
              now() + ${interval(this.configured.sessions.absoluteExpiryMs)}::interval, now())`;
    return { sessionId, secret };
  }

  /**
   * The session the cookie secret belongs to, if it is valid now; refreshes
   * `last_seen_at` when it is older than the throttle interval. `undefined` for
   * a missing, malformed, unknown, revoked or expired secret.
   */
  async authenticate(secret: string | undefined): Promise<SessionContext | undefined> {
    const row = await this.liveRow(secret);
    if (row === undefined) return undefined;
    if (row.stale) {
      // One conditional statement: concurrent requests write at most once per interval.
      await this.db.$executeRaw`
        UPDATE sessions SET last_seen_at = now()
        WHERE id = ${row.id}::uuid AND revoked_at IS NULL
          AND last_seen_at <= now() - ${interval(this.tuning.sessions.lastSeenThrottleMs)}::interval`;
    }
    return { sessionId: row.id, userId: row.user_id };
  }

  /**
   * The session the cookie secret belongs to, if it is valid now, without
   * refreshing `last_seen_at`: for a public route that only checks the session
   * it carries (the CSRF guard on login, B1.9).
   */
  async findLive(secret: string | undefined): Promise<SessionContext | undefined> {
    const row = await this.liveRow(secret);
    return row === undefined ? undefined : { sessionId: row.id, userId: row.user_id };
  }

  private async liveRow(
    secret: string | undefined,
  ): Promise<{ id: string; user_id: string; stale: boolean } | undefined> {
    const verifier = sessionVerifierOf(secret);
    if (verifier === undefined) return undefined;
    const rows = await this.db.$queryRaw<{ id: string; user_id: string; stale: boolean }[]>`
      SELECT id::text AS id, user_id::text AS user_id,
             last_seen_at <= now() - ${interval(this.tuning.sessions.lastSeenThrottleMs)}::interval
               AS stale
      FROM sessions
      WHERE token_verifier = ${verifier}
        AND revoked_at IS NULL
        AND expires_at > now()
        AND last_seen_at > now() - ${interval(this.configured.sessions.idleExpiryMs)}::interval`;
    return rows[0];
  }

  /**
   * Revokes one session (logout). Idempotent: revoking a revoked session
   * changes nothing and publishes nothing. Returns whether this call revoked it.
   */
  async revoke(sessionId: string, options: TransactionOptions = {}): Promise<boolean> {
    return runInTransaction(
      this.db,
      async (tx) => {
        const rows = await tx.db.$queryRaw<RevokedRow[]>`
          UPDATE sessions SET revoked_at = now()
          WHERE id = ${sessionId}::uuid AND revoked_at IS NULL
          RETURNING id::text AS id, user_id::text AS user_id, revoked_at`;
        this.publishRevoked(tx, rows);
        return rows.length > 0;
      },
      options,
    );
  }

  /**
   * In `tx`, revokes the still-valid session the cookie secret belongs to, if
   * any: a sign-in replaces the session the browser already had (rotation).
   */
  async revokePresented(tx: Transaction, secret: string | undefined): Promise<void> {
    const verifier = sessionVerifierOf(secret);
    if (verifier === undefined) return;
    const rows = await tx.db.$queryRaw<RevokedRow[]>`
      UPDATE sessions SET revoked_at = now()
      WHERE token_verifier = ${verifier}
        AND revoked_at IS NULL
        AND expires_at > now()
        AND last_seen_at > now() - ${interval(this.configured.sessions.idleExpiryMs)}::interval
      RETURNING id::text AS id, user_id::text AS user_id, revoked_at`;
    this.publishRevoked(tx, rows);
  }

  /**
   * In `tx`, revokes the session `sessionId` if it is still unrevoked and
   * returns whether it did: a command that replaces the current session
   * (linking Google, B1.13; System Design §6.2) rolls back when the session was
   * signed out meanwhile. Published as SESSION_REVOKED after commit.
   */
  async revokeCurrent(tx: Transaction, sessionId: string): Promise<boolean> {
    const rows = await tx.db.$queryRaw<RevokedRow[]>`
      UPDATE sessions SET revoked_at = now()
      WHERE id = ${sessionId}::uuid AND revoked_at IS NULL
      RETURNING id::text AS id, user_id::text AS user_id, revoked_at`;
    this.publishRevoked(tx, rows);
    return rows.length > 0;
  }

  /**
   * In `tx`, revokes every unrevoked session of `userId` except `keepSessionId`
   * (password change and reset, B1.11; System Design §6.2). Returns the revoked
   * session IDs, published as one SESSION_REVOKED event after commit.
   */
  async revokeAllExcept(
    tx: Transaction,
    userId: string,
    keepSessionId: string | null,
  ): Promise<string[]> {
    const rows = await tx.db.$queryRaw<RevokedRow[]>`
      UPDATE sessions SET revoked_at = now()
      WHERE user_id = ${userId}::uuid AND revoked_at IS NULL
        AND (${keepSessionId}::uuid IS NULL OR id <> ${keepSessionId}::uuid)
      RETURNING id::text AS id, user_id::text AS user_id, revoked_at`;
    this.publishRevoked(tx, rows);
    return rows.map((row) => row.id).sort();
  }

  private publishRevoked(tx: Transaction, rows: readonly RevokedRow[]): void {
    const first = rows[0];
    if (first === undefined) return;
    // `now()` is the transaction's start time, so every row of one statement has the same value.
    this.securityEvents.publishAfterCommit(tx, {
      type: 'SESSION_REVOKED',
      userId: first.user_id,
      sessionIds: rows.map((row) => row.id).sort(),
      occurredAt: first.revoked_at,
    });
  }
}
