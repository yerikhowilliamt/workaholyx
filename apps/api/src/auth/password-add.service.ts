// Adding a password to an account that has none (B1.13, PRD FR-01 and AC-31,
// System Design §8.1): a Google-first user may add a password without creating
// another account. The signed-in session is the only proof asked for; no
// re-authentication (the PRD asks for none; a choice reported in the handoff).
// The password follows the registration bounds (B1.5). An account that already
// has a password is refused with PASSWORD_ALREADY_SET: changing it is the
// change route, which verifies the current one (B1.11).
//
// Adding is not a change or a reset of a password someone else may know, so
// the session is not rotated and no other session is revoked (§6.2 names
// change and reset only). PASSWORD_CHANGED is still published after commit, so
// the security journal records that the account's credentials changed
// (§5.4.4).
//
// The insert is conditional on the primary key (`user_id`): of two concurrent
// adds, the second waits for the first to commit and then inserts nothing. The
// session is checked last, in the credential → tokens → sessions order of
// B1.11: a session signed out meanwhile rolls the add back.
import { Inject, Injectable } from '@nestjs/common';
import type { PasswordAddRequest } from '@workaholyx/contracts';

import { PRISMA_CLIENT } from '../database/database.module.js';
import type { PrismaClient } from '../database/prisma-client.js';
import { runInTransaction, type TransactionOptions } from '../database/transaction.js';
import { ApiError } from '../http/api-error.js';
import { PasswordHasher } from '../identity/password-hasher.js';
import { SecurityEvents } from '../security-events/security-events.service.js';
import type { SessionContext } from './session.service.js';

@Injectable()
export class PasswordAddService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly db: PrismaClient,
    private readonly hasher: PasswordHasher,
    private readonly securityEvents: SecurityEvents,
  ) {}

  async add(
    session: SessionContext,
    input: PasswordAddRequest,
    options: TransactionOptions = {},
  ): Promise<void> {
    const { userId } = session;
    // Refused before any Argon2id work when the answer is already known.
    const existing = await this.db.$queryRaw<{ user_id: string }[]>`
      SELECT user_id::text AS user_id FROM password_credentials WHERE user_id = ${userId}::uuid`;
    if (existing.length > 0) throw new ApiError('PASSWORD_ALREADY_SET');
    const passwordHash = await this.hasher.hash(input.password);

    await runInTransaction(
      this.db,
      async (tx) => {
        const inserted = await tx.db.$queryRaw<{ updated_at: Date }[]>`
          INSERT INTO password_credentials (user_id, password_hash, updated_at)
          VALUES (${userId}::uuid, ${passwordHash}, now())
          ON CONFLICT (user_id) DO NOTHING
          RETURNING updated_at`;
        const occurredAt = inserted[0]?.updated_at;
        if (occurredAt === undefined) throw new ApiError('PASSWORD_ALREADY_SET');

        const live = await tx.db.$queryRaw<{ id: string }[]>`
          SELECT id::text AS id FROM sessions
          WHERE id = ${session.sessionId}::uuid AND revoked_at IS NULL
          FOR SHARE`;
        if (live.length === 0) throw new ApiError('UNAUTHENTICATED');

        this.securityEvents.publishAfterCommit(tx, {
          type: 'PASSWORD_CHANGED',
          userId,
          occurredAt,
        });
      },
      options,
    );
  }
}
