import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { CurrentUser, ErrorCode, LoginRequest, RegisterRequest } from '@workaholyx/contracts';
import { AppConfig } from '../../common/config/config.module';
import { PrismaService } from '../../common/database/prisma.service';
import { runInTransaction } from '../../common/database/transaction';
import { ApiException } from '../../common/http/exception.filter';
import { declareRateLimit, RateLimiter } from '../../common/http/rate-limit';
import { uuidv7 } from '../../common/ids/uuidv7';
import { ApiLogger } from '../../common/logging/logger.module';
import type { Prisma } from '../../generated/prisma/client';
import { enqueueJob } from '../jobs/job-queue';
import { authEmailJob } from '../jobs/send-email.handler';
import { issueAuthToken } from './auth-tokens';
import { DUMMY_PASSWORD_HASH, hashPassword, verifyPassword } from './passwords';
import { readSessionToken } from './session.guard';
import {
  createSession,
  type CreatedSession,
  findSession,
  type FoundSession,
  revokeSession,
} from './sessions';

// Account actions (PRD FR-01, System Design 8.1). Each action writes one log line with a fixed
// event, an outcome code and the user ID: never an email address, a password, a token or a cookie.

/** Sign-in attempts per email address, successful ones included. The key is the address's digest. */
const LOGIN_EMAIL_LIMIT = declareRateLimit({
  name: 'auth.login.email',
  limit: 10,
  windowSeconds: 600,
});

/** The current user and the session that was just started; the token goes into the cookie. */
export interface StartedSession {
  readonly user: CurrentUser;
  readonly session: CreatedSession;
}

type AccountEvent = 'auth.register' | 'auth.login' | 'auth.logout';

@Injectable()
export class AccountsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly limiter: RateLimiter,
    private readonly logger: ApiLogger,
  ) {}

  /**
   * Creates the account, its password credential, the verification token and its email job, and
   * starts a session, all in one transaction: a user never exists without its token and its job.
   */
  async register(input: RegisterRequest): Promise<StartedSession> {
    // Before the transaction: about 40 ms of work that needs no connection and no lock.
    const passwordHash = await hashPassword(input.password);
    return runInTransaction(
      this.prisma,
      async ({ tx, afterCommit }) => {
        const id = uuidv7();
        // The unique index on email decides, also under concurrency: a second registration
        // waits for the first one's transaction and inserts nothing once that has committed.
        const inserted = await tx.$queryRaw<{ id: string }[]>`
          INSERT INTO users (id, email, name, updated_at)
          VALUES (${id}::uuid, ${input.email}, ${input.name}, now())
          ON CONFLICT (email) DO NOTHING
          RETURNING id`;
        if (inserted.length === 0) {
          throw this.refused('auth.register', 'EMAIL_ALREADY_REGISTERED', null);
        }
        await tx.$executeRaw`
          INSERT INTO password_credentials (user_id, password_hash, updated_at)
          VALUES (${id}::uuid, ${passwordHash}, now())`;
        const token = await issueAuthToken(tx, this.config, id, 'EMAIL_VERIFICATION');
        await enqueueJob(tx, authEmailJob(token.id));
        const session = await createSession(tx, this.config, id);
        const user = await this.currentUser(id, tx);
        afterCommit(() => {
          this.log('info', 'auth.register', 'OK', id);
        });
        return { user, session };
      },
      { label: 'auth.register' },
    );
  }

  /**
   * Password sign-in. A wrong password, an unknown email and an account without a password do
   * the same work and get the same answer. `cookieHeader` is the request's Cookie header: the
   * valid session it names, whoever it belongs to, is revoked when the sign-in succeeds.
   * The password is verified before the transaction, so a queue of slow hashes holds no
   * database connection; under the lock only a hash that changed in between is verified again.
   */
  async login(input: LoginRequest, cookieHeader: string | undefined): Promise<StartedSession> {
    const { name, limit, windowSeconds } = LOGIN_EMAIL_LIMIT;
    const key = createHash('sha256').update(input.email).digest('base64url');
    this.limiter.consume(name, key, limit, windowSeconds);
    const presented = readSessionToken(cookieHeader);

    // Before the transaction: the verification (about 40 ms) holds no connection and no lock.
    const [seen] = await this.prisma.$queryRaw<{ passwordHash: string }[]>`
      SELECT p.password_hash AS "passwordHash"
        FROM users u JOIN password_credentials p ON p.user_id = u.id
       WHERE u.email = ${input.email}::citext`;
    const verified = await verifyPassword(
      seen?.passwordHash ?? DUMMY_PASSWORD_HASH,
      input.password,
    );

    return runInTransaction(
      this.prisma,
      async ({ tx, lockRows, afterCommit }) => {
        const [found] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM users WHERE email = ${input.email}::citext`;
        const userId = found?.id ?? null;
        let credential: { passwordHash: string; requiresReset: boolean } | undefined;
        if (userId !== null) {
          // Held to COMMIT, and the hash is read again under it: a credential change (FOR
          // UPDATE) either waits for this sign-in and then revokes its session, or is seen here.
          await lockRows('entity', 'users', [userId], 'SHARE');
          [credential] = await tx.$queryRaw<{ passwordHash: string; requiresReset: boolean }[]>`
            SELECT password_hash AS "passwordHash", requires_reset AS "requiresReset"
              FROM password_credentials WHERE user_id = ${userId}::uuid`;
        }
        // A hash that changed since the verification is verified again, under the lock: the
        // answer is always for the credential that is committed now.
        const matches =
          credential !== undefined && credential.passwordHash !== seen?.passwordHash
            ? await verifyPassword(credential.passwordHash, input.password)
            : verified;
        if (!matches || userId === null || credential === undefined) {
          throw this.refused('auth.login', 'INVALID_CREDENTIALS', userId);
        }
        if (credential.requiresReset) {
          throw this.refused('auth.login', 'PASSWORD_RESET_REQUIRED', userId);
        }
        const old = presented === null ? null : await findSession(tx, this.config, presented);
        if (old !== null) await revokeSession(tx, old.sessionId);
        const session = await createSession(tx, this.config, userId);
        const user = await this.currentUser(userId, tx);
        afterCommit(() => {
          this.log('info', 'auth.login', 'OK', userId);
        });
        return { user, session };
      },
      { label: 'auth.login' },
    );
  }

  /** Revokes the session; one that was revoked since the guard admitted it is left as it is. */
  async logout(session: FoundSession): Promise<void> {
    const revoked = await revokeSession(this.prisma, session.sessionId);
    this.log('info', 'auth.logout', revoked ? 'OK' : 'ALREADY_REVOKED', session.userId);
  }

  /** The current user model of `userId`, read through `client` (a transaction, or autocommit). */
  async currentUser(
    userId: string,
    client: Prisma.TransactionClient = this.prisma,
  ): Promise<CurrentUser> {
    const [user] = await client.$queryRaw<CurrentUser[]>`
      SELECT u.id, u.name, u.email::text AS email,
             u.email_verified_at IS NOT NULL AS "emailVerified",
             EXISTS (SELECT 1 FROM password_credentials p WHERE p.user_id = u.id) AS "hasPassword",
             EXISTS (SELECT 1 FROM google_identities g WHERE g.user_id = u.id) AS "googleLinked"
        FROM users u WHERE u.id = ${userId}::uuid`;
    if (user === undefined) throw new Error('The signed-in user has no row.');
    return user;
  }

  /** Logs the refusal and returns the exception to throw. */
  private refused(event: AccountEvent, code: ErrorCode, userId: string | null): ApiException {
    this.log('warn', event, code, userId);
    return new ApiException(code);
  }

  private log(
    level: 'info' | 'warn',
    event: AccountEvent,
    outcome: string,
    userId: string | null,
  ): void {
    this.logger.write(level, { event, outcome, userId }, 'Account action');
  }
}
