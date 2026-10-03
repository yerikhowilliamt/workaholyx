// Password change for a signed-in user (B1.11, PRD FR-01, System Design §6.2,
// §8.1, §5.4.4). The current password is verified first with the sign-in rules
// (B1.8): a wrong password and an account without one (Google-only; adding a
// password is B1.13) get the same INVALID_CREDENTIALS after one Argon2id
// verification, against the dummy hash when there is no stored hash; a
// credential marked for reset by restore reconciliation refuses its old
// password (PASSWORD_RESET_REQUIRED). Then, in one transaction: the credential
// is locked and must still hold the verified hash (a concurrent change or reset
// wins), the new hash is written, every session of the user is revoked and a
// new one is created for this browser (rotation: new identifier and secret).
// PASSWORD_CHANGED and one SESSION_REVOKED event listing every revoked
// session, including the replaced current one, are published after commit.
// If the current session was revoked concurrently (logout), nothing changes.
import { Inject, Injectable } from '@nestjs/common';
import type { PasswordChangeRequest } from '@workaholyx/contracts';

import { PRISMA_CLIENT } from '../database/database.module.js';
import type { PrismaClient } from '../database/prisma-client.js';
import { runInTransaction, type TransactionOptions } from '../database/transaction.js';
import { ApiError } from '../http/api-error.js';
import { PasswordHasher } from '../identity/password-hasher.js';
import { SecurityEvents } from '../security-events/security-events.service.js';
import { DummyPasswordHash } from './dummy-password-hash.js';
import { type CreatedSession, type SessionContext, SessionService } from './session.service.js';

interface CredentialRow {
  password_hash: string;
  requires_reset: boolean;
}

@Injectable()
export class PasswordChangeService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly db: PrismaClient,
    private readonly hasher: PasswordHasher,
    private readonly dummyHash: DummyPasswordHash,
    private readonly sessions: SessionService,
    private readonly securityEvents: SecurityEvents,
  ) {}

  /** Returns the new session that replaces `session`. */
  async change(
    session: SessionContext,
    input: PasswordChangeRequest,
    options: TransactionOptions = {},
  ): Promise<CreatedSession> {
    const { userId } = session;
    const credentials = await this.db.$queryRaw<CredentialRow[]>`
      SELECT password_hash, requires_reset FROM password_credentials
      WHERE user_id = ${userId}::uuid`;
    const credential = credentials[0];
    if (credential === undefined) {
      await this.dummyHash.verify(input.currentPassword);
      throw new ApiError('INVALID_CREDENTIALS');
    }
    if (!(await this.hasher.verify(input.currentPassword, credential.password_hash))) {
      throw new ApiError('INVALID_CREDENTIALS');
    }
    if (credential.requires_reset) throw new ApiError('PASSWORD_RESET_REQUIRED');
    const newHash = await this.hasher.hash(input.newPassword);

    return runInTransaction(
      this.db,
      async (tx) => {
        const locked = await tx.db.$queryRaw<CredentialRow[]>`
          SELECT password_hash, requires_reset FROM password_credentials
          WHERE user_id = ${userId}::uuid FOR UPDATE`;
        const current = locked[0];
        // Changed or reset since the verification: the password given is no longer current.
        if (current?.password_hash !== credential.password_hash) {
          throw new ApiError('INVALID_CREDENTIALS');
        }
        if (current.requires_reset) throw new ApiError('PASSWORD_RESET_REQUIRED');

        const updated = await tx.db.$queryRaw<{ updated_at: Date }[]>`
          UPDATE password_credentials SET password_hash = ${newHash}, updated_at = now()
          WHERE user_id = ${userId}::uuid
          RETURNING updated_at`;
        const revoked = await this.sessions.revokeAllExcept(tx, userId, null);
        // Signed out concurrently: roll back rather than sign this browser in again.
        if (!revoked.includes(session.sessionId)) throw new ApiError('UNAUTHENTICATED');
        const occurredAt = updated[0]?.updated_at;
        if (occurredAt === undefined) throw new Error('The locked credential was not updated');
        this.securityEvents.publishAfterCommit(tx, {
          type: 'PASSWORD_CHANGED',
          userId,
          occurredAt,
        });
        return this.sessions.create(tx, userId);
      },
      options,
    );
  }
}
