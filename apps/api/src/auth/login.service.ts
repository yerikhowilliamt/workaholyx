// Password sign-in (B1.8, PRD FR-01, System Design §8.1, ERD §2.1). The
// password is checked first; only then are a missing email verification and a
// pending reset reported, so neither reveals that an account exists to someone
// who does not know its password. An unknown email, an account without a
// password (Google only) and a wrong password get the same INVALID_CREDENTIALS
// error, after verifying against a dummy hash with the current parameters, so
// the time taken does not reveal which. Every sign-in creates a new session
// (new identifier and secret) and revokes the session the request carried.
//
// The session is created while the password credential is locked and still
// holds the verified hash (B1.11): a password change or reset takes the same
// row FOR UPDATE before it revokes sessions, so it either waits for this
// sign-in and then revokes its session too, or commits first and this sign-in
// fails as a wrong password. Without the lock, a sign-in with the old password
// could create a session the change never saw.
import { Inject, Injectable } from '@nestjs/common';
import type { CurrentUser, LoginRequest } from '@workaholyx/contracts';

import { PRISMA_CLIENT } from '../database/database.module.js';
import type { PrismaClient } from '../database/prisma-client.js';
import { runInTransaction, type TransactionOptions } from '../database/transaction.js';
import { ApiError } from '../http/api-error.js';
import { PasswordHasher } from '../identity/password-hasher.js';
import { DummyPasswordHash } from './dummy-password-hash.js';
import { SessionService } from './session.service.js';

export interface SignedIn {
  readonly user: CurrentUser;
  readonly sessionId: string;
  /** The new cookie value. */
  readonly secret: string;
}

interface AccountRow {
  id: string;
  email: string;
  name: string;
  verified: boolean;
  password_hash: string | null;
  requires_reset: boolean | null;
}

@Injectable()
export class LoginService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly db: PrismaClient,
    private readonly hasher: PasswordHasher,
    private readonly sessions: SessionService,
    private readonly dummyHash: DummyPasswordHash,
  ) {}

  async login(
    input: LoginRequest,
    presentedSecret: string | undefined,
    options: TransactionOptions = {},
  ): Promise<SignedIn> {
    const rows = await this.db.$queryRaw<AccountRow[]>`
      SELECT u.id::text AS id, u.email::text AS email, u.name,
             u.email_verified_at IS NOT NULL AS verified,
             c.password_hash, c.requires_reset
      FROM users u LEFT JOIN password_credentials c ON c.user_id = u.id
      WHERE u.email = ${input.email}`;
    const account = rows[0];
    const storedHash = account?.password_hash ?? null;
    if (account === undefined || storedHash === null) {
      await this.dummyHash.verify(input.password);
      throw new ApiError('INVALID_CREDENTIALS');
    }
    if (!(await this.hasher.verify(input.password, storedHash))) {
      throw new ApiError('INVALID_CREDENTIALS');
    }
    if (!account.verified) throw new ApiError('EMAIL_NOT_VERIFIED');
    if (account.requires_reset === true) throw new ApiError('PASSWORD_RESET_REQUIRED');

    // Upgrade a hash made with other parameters while the password is at hand.
    const rehashed = this.hasher.needsRehash(storedHash)
      ? await this.hasher.hash(input.password)
      : undefined;

    const session = await runInTransaction(
      this.db,
      async (tx) => {
        // Lock the credential while it still holds the verified hash (see the
        // header comment); otherwise a change or reset committed since the
        // verification, and the password is no longer right.
        const unchanged =
          rehashed === undefined
            ? (
                await tx.db.$queryRaw<{ user_id: string }[]>`
                  SELECT user_id::text AS user_id FROM password_credentials
                  WHERE user_id = ${account.id}::uuid AND password_hash = ${storedHash}
                    AND requires_reset = false
                  FOR SHARE`
              ).length
            : // Upgrade a hash made with other parameters, only over the verified one.
              await tx.db.$executeRaw`
                UPDATE password_credentials SET password_hash = ${rehashed}, updated_at = now()
                WHERE user_id = ${account.id}::uuid AND password_hash = ${storedHash}
                  AND requires_reset = false`;
        if (unchanged === 0) throw new ApiError('INVALID_CREDENTIALS');
        await this.sessions.revokePresented(tx, presentedSecret);
        return this.sessions.create(tx, account.id);
      },
      options,
    );
    return {
      user: { userId: account.id, name: account.name, email: account.email },
      sessionId: session.sessionId,
      secret: session.secret,
    };
  }
}
