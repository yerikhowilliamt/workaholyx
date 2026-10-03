// Password sign-in (B1.8, PRD FR-01, System Design §8.1, ERD §2.1). The
// password is checked first; only then are a missing email verification and a
// pending reset reported, so neither reveals that an account exists to someone
// who does not know its password. An unknown email, an account without a
// password (Google only) and a wrong password get the same INVALID_CREDENTIALS
// error, after verifying against a dummy hash with the current parameters, so
// the time taken does not reveal which. Every sign-in creates a new session
// (new identifier and secret) and revokes the session the request carried.
import { randomBytes } from 'node:crypto';

import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { CurrentUser, LoginRequest } from '@workaholyx/contracts';

import { PRISMA_CLIENT } from '../database/database.module.js';
import type { PrismaClient } from '../database/prisma-client.js';
import { runInTransaction } from '../database/transaction.js';
import { ApiError } from '../http/api-error.js';
import { PasswordHasher } from '../identity/password-hasher.js';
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
export class LoginService implements OnModuleInit {
  /** A hash of a random password nobody knows, made with the current parameters. */
  private dummyHash: string | undefined;

  constructor(
    @Inject(PRISMA_CLIENT) private readonly db: PrismaClient,
    private readonly hasher: PasswordHasher,
    private readonly sessions: SessionService,
  ) {}

  async onModuleInit(): Promise<void> {
    this.dummyHash = await this.hasher.hash(randomBytes(32).toString('base64url'));
  }

  async login(input: LoginRequest, presentedSecret: string | undefined): Promise<SignedIn> {
    const rows = await this.db.$queryRaw<AccountRow[]>`
      SELECT u.id::text AS id, u.email::text AS email, u.name,
             u.email_verified_at IS NOT NULL AS verified,
             c.password_hash, c.requires_reset
      FROM users u LEFT JOIN password_credentials c ON c.user_id = u.id
      WHERE u.email = ${input.email}`;
    const account = rows[0];
    const storedHash = account?.password_hash ?? null;
    if (account === undefined || storedHash === null) {
      await this.hasher.verify(input.password, this.requireDummyHash());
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

    const session = await runInTransaction(this.db, async (tx) => {
      if (rehashed !== undefined) {
        // Only over the hash that was verified: a concurrent password change wins.
        await tx.db.$executeRaw`
          UPDATE password_credentials SET password_hash = ${rehashed}, updated_at = now()
          WHERE user_id = ${account.id}::uuid AND password_hash = ${storedHash}`;
      }
      await this.sessions.revokePresented(tx, presentedSecret);
      return this.sessions.create(tx, account.id);
    });
    return {
      user: { userId: account.id, name: account.name, email: account.email },
      sessionId: session.sessionId,
      secret: session.secret,
    };
  }

  private requireDummyHash(): string {
    if (this.dummyHash === undefined) throw new Error('LoginService is not initialized');
    return this.dummyHash;
  }
}
