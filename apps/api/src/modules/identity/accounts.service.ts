import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type {
  AddPasswordRequest,
  ChangePasswordRequest,
  CurrentUser,
  EmailVerificationConfirmRequest,
  ErrorCode,
  LoginRequest,
  PasswordResetConfirmRequest,
  PasswordResetRequest,
  RegisterRequest,
} from '@workaholyx/contracts';
import { AppConfig } from '../../common/config/config.module';
import { PrismaService } from '../../common/database/prisma.service';
import { runInTransaction } from '../../common/database/transaction';
import { ApiException } from '../../common/http/exception.filter';
import { declareRateLimit, RateLimiter } from '../../common/http/rate-limit';
import { uuidv7 } from '../../common/ids/uuidv7';
import { tokenVerifier } from '../../common/tokens/emailed-tokens';
import { ApiLogger } from '../../common/logging/logger.module';
import { SecurityJournal, type SecurityEvent } from '../../common/storage/security-journal';
import type { Prisma } from '../../generated/prisma/client';
import { authEmailJob, enqueueJob } from '../jobs/job-queue';
import { consumeAuthToken, issueAuthToken } from './auth-tokens';
import { DUMMY_PASSWORD_HASH, hashPassword, verifyPassword } from './passwords';
import { readSessionToken } from './session.guard';
import {
  createSession,
  type CreatedSession,
  findSession,
  type FoundSession,
  revokeSession,
  revokeUserSessions,
} from './sessions';

// Account actions (PRD FR-01, System Design 8.1). Each action writes one log line with a fixed
// event, an outcome code and the user ID: never an email address, a password, a token or a cookie.

/** Sign-in attempts per email address, successful ones included. The key is the address's digest. */
const LOGIN_EMAIL_LIMIT = declareRateLimit({
  name: 'auth.login.email',
  limit: 10,
  windowSeconds: 600,
});

/** Reset requests per email address, unknown ones included. The key is the address's digest. */
const RESET_EMAIL_LIMIT = declareRateLimit({
  name: 'auth.password-reset.email',
  limit: 5,
  windowSeconds: 3600,
});

/** The current user and the session that was just started; the token goes into the cookie. */
export interface StartedSession {
  readonly user: CurrentUser;
  readonly session: CreatedSession;
}

type AccountEvent =
  | 'auth.register'
  | 'auth.login'
  | 'auth.logout'
  | 'auth.email-verification.confirm'
  | 'auth.email-verification.resend'
  | 'auth.password-reset.request'
  | 'auth.password-reset.confirm'
  | 'auth.password.change'
  | 'auth.password.add';

interface Credential {
  readonly passwordHash: string;
  readonly requiresReset: boolean;
}

@Injectable()
export class AccountsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly limiter: RateLimiter,
    private readonly logger: ApiLogger,
    private readonly journal: SecurityJournal,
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
    if (revoked) {
      const { userId, sessionId } = session;
      await this.journal.record([{ type: 'SESSION_REVOKED', userId, sessionId }]);
    }
    this.log('info', 'auth.logout', revoked ? 'OK' : 'ALREADY_REVOKED', session.userId);
  }

  /**
   * Consumes a verification token and marks the email verified. No session is needed. An email
   * that is already verified keeps its first verification time; the token is consumed anyway.
   */
  async confirmEmail(input: EmailVerificationConfirmRequest): Promise<void> {
    const event = 'auth.email-verification.confirm';
    const userId = await this.usableTokenOwner(input.token, 'EMAIL_VERIFICATION');
    if (userId === null) throw this.refused(event, 'TOKEN_INVALID', null);
    await runInTransaction(
      this.prisma,
      async ({ tx, lockRows, afterCommit }) => {
        // The user row before the token row, as every identity path takes them.
        await lockRows('entity', 'users', [userId], 'UPDATE');
        if ((await consumeAuthToken(tx, input.token, 'EMAIL_VERIFICATION')) === null) {
          throw this.refused(event, 'TOKEN_INVALID', null);
        }
        const verified = await tx.$executeRaw`
          UPDATE users SET email_verified_at = now(), updated_at = now()
           WHERE id = ${userId}::uuid AND email_verified_at IS NULL`;
        afterCommit(() => {
          this.log('info', event, verified > 0 ? 'OK' : 'ALREADY_VERIFIED', userId);
        });
      },
      { label: event },
    );
  }

  /**
   * Issues a new verification token and its email job. Earlier tokens stay valid until they
   * expire. A resend that races a confirmation can still queue one email; its link answers 204.
   */
  async resendVerification(userId: string): Promise<void> {
    const event = 'auth.email-verification.resend';
    await runInTransaction(
      this.prisma,
      async ({ tx, afterCommit }) => {
        const [user] = await tx.$queryRaw<{ verified: boolean }[]>`
          SELECT email_verified_at IS NOT NULL AS verified FROM users WHERE id = ${userId}::uuid`;
        if (user === undefined) throw new Error('The signed-in user has no row.');
        if (user.verified) throw this.refused(event, 'EMAIL_ALREADY_VERIFIED', userId);
        const token = await issueAuthToken(tx, this.config, userId, 'EMAIL_VERIFICATION');
        await enqueueJob(tx, authEmailJob(token.id));
        afterCommit(() => {
          this.log('info', event, 'OK', userId);
        });
      },
      { label: event },
    );
  }

  /**
   * Issues a reset token and its email job when the address belongs to an account with a
   * password. A password account, an account without one and an unknown address run the same
   * transaction and get the same answer.
   */
  async requestPasswordReset(input: PasswordResetRequest): Promise<void> {
    const event = 'auth.password-reset.request';
    const { name, limit, windowSeconds } = RESET_EMAIL_LIMIT;
    const key = createHash('sha256').update(input.email).digest('base64url');
    this.limiter.consume(name, key, limit, windowSeconds);
    await runInTransaction(
      this.prisma,
      async ({ tx, afterCommit }) => {
        const [found] = await tx.$queryRaw<{ id: string }[]>`
          SELECT u.id FROM users u JOIN password_credentials p ON p.user_id = u.id
           WHERE u.email = ${input.email}::citext`;
        if (found !== undefined) {
          const token = await issueAuthToken(tx, this.config, found.id, 'PASSWORD_RESET');
          await enqueueJob(tx, authEmailJob(token.id));
        }
        afterCommit(() => {
          this.log('info', event, found === undefined ? 'NOT_ISSUED' : 'OK', found?.id ?? null);
        });
      },
      { label: event },
    );
  }

  /**
   * Consumes a reset token, stores the new password, clears requiresReset, consumes the user's
   * other reset tokens and revokes every session of the user. It starts no session.
   */
  async confirmPasswordReset(input: PasswordResetConfirmRequest): Promise<void> {
    const event = 'auth.password-reset.confirm';
    // Before any work: a token that matches no usable row costs no hash.
    const userId = await this.usableTokenOwner(input.token, 'PASSWORD_RESET');
    if (userId === null) throw this.refused(event, 'TOKEN_INVALID', null);
    // Before the transaction: about 40 ms of work that needs no connection and no lock.
    const passwordHash = await hashPassword(input.newPassword);
    await runInTransaction(
      this.prisma,
      async ({ tx, lockRows, afterCommit }) => {
        // The user row before its token rows: two resets of one user queue here instead of
        // deadlocking on each other's token in the update below.
        await lockRows('entity', 'users', [userId], 'UPDATE');
        if ((await consumeAuthToken(tx, input.token, 'PASSWORD_RESET')) === null) {
          throw this.refused(event, 'TOKEN_INVALID', null);
        }
        await this.consumeResetTokens(tx, userId);
        const updated = await tx.$executeRaw`
          UPDATE password_credentials
             SET password_hash = ${passwordHash}, requires_reset = false, updated_at = now()
           WHERE user_id = ${userId}::uuid`;
        if (updated === 0) throw new Error('A reset token belongs to a user without a password.');
        const revoked = await revokeUserSessions(tx, userId);
        afterCommit(async () => {
          this.log('info', event, 'OK', userId);
          await this.journal.record([
            { type: 'PASSWORD_RESET', userId },
            ...sessionEvents(userId, revoked),
          ]);
        });
      },
      { label: event },
    );
  }

  /**
   * Changes the password after checking the current one, consumes the user's usable reset
   * tokens and revokes every other session of the user. The verification and the new hash run before the transaction; under the user-row lock
   * only a hash that changed in between is verified again.
   */
  async changePassword(session: FoundSession, input: ChangePasswordRequest): Promise<void> {
    const { userId, sessionId } = session;
    const seen = await this.credentialOf(this.prisma, userId);
    const verified =
      seen !== undefined && (await verifyPassword(seen.passwordHash, input.currentPassword));
    this.checkCurrentPassword(userId, seen, verified);
    const passwordHash = await hashPassword(input.newPassword);
    await runInTransaction(
      this.prisma,
      async ({ tx, lockRows, afterCommit }) => {
        await lockRows('entity', 'users', [userId], 'UPDATE');
        const credential = await this.credentialOf(tx, userId);
        const matches =
          credential !== undefined && credential.passwordHash !== seen?.passwordHash
            ? await verifyPassword(credential.passwordHash, input.currentPassword)
            : verified;
        this.checkCurrentPassword(userId, credential, matches);
        // A reset link asked for before the change must not set a password after it.
        await this.consumeResetTokens(tx, userId);
        await tx.$executeRaw`
          UPDATE password_credentials SET password_hash = ${passwordHash}, updated_at = now()
           WHERE user_id = ${userId}::uuid`;
        const revoked = await revokeUserSessions(tx, userId, { except: sessionId });
        afterCommit(async () => {
          this.log('info', 'auth.password.change', 'OK', userId);
          await this.journal.record([
            { type: 'PASSWORD_CHANGED', userId },
            ...sessionEvents(userId, revoked),
          ]);
        });
      },
      { label: 'auth.password.change' },
    );
  }

  /** Adds a password to an account that has none. The user's sessions are left as they are. */
  async addPassword(session: FoundSession, input: AddPasswordRequest): Promise<void> {
    const event = 'auth.password.add';
    const { userId } = session;
    // A lookup first, so an account that has a password costs no hash.
    if ((await this.credentialOf(this.prisma, userId)) !== undefined) {
      throw this.refused(event, 'PASSWORD_ALREADY_SET', userId);
    }
    const passwordHash = await hashPassword(input.newPassword);
    await runInTransaction(
      this.prisma,
      async ({ tx, lockRows, afterCommit }) => {
        await lockRows('entity', 'users', [userId], 'UPDATE');
        const inserted = await tx.$queryRaw<{ userId: string }[]>`
          INSERT INTO password_credentials (user_id, password_hash, updated_at)
          VALUES (${userId}::uuid, ${passwordHash}, now())
          ON CONFLICT (user_id) DO NOTHING
          RETURNING user_id AS "userId"`;
        if (inserted.length === 0) throw this.refused(event, 'PASSWORD_ALREADY_SET', userId);
        afterCommit(() => {
          this.log('info', event, 'OK', userId);
        });
      },
      { label: event },
    );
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

  private async credentialOf(
    client: Prisma.TransactionClient,
    userId: string,
  ): Promise<Credential | undefined> {
    const [credential] = await client.$queryRaw<Credential[]>`
      SELECT password_hash AS "passwordHash", requires_reset AS "requiresReset"
        FROM password_credentials WHERE user_id = ${userId}::uuid`;
    return credential;
  }

  /**
   * The owner of `token` when it is usable for `purpose`, read without a lock: it names the
   * user row to lock first; the conditional UPDATE under that lock decides.
   */
  private async usableTokenOwner(
    token: string,
    purpose: 'EMAIL_VERIFICATION' | 'PASSWORD_RESET',
  ): Promise<string | null> {
    const [row] = await this.prisma.$queryRaw<{ userId: string }[]>`
      SELECT user_id AS "userId" FROM auth_tokens
       WHERE token_verifier = ${tokenVerifier(token)} AND purpose = ${purpose}::auth_token_purpose
         AND consumed_at IS NULL AND expires_at > now()`;
    return row?.userId ?? null;
  }

  /** Consumes every usable PASSWORD_RESET token of `userId`; the caller holds the user row. */
  private async consumeResetTokens(tx: Prisma.TransactionClient, userId: string): Promise<void> {
    await tx.$executeRaw`
      UPDATE auth_tokens SET consumed_at = now()
       WHERE user_id = ${userId}::uuid AND purpose = 'PASSWORD_RESET'::auth_token_purpose
         AND consumed_at IS NULL AND expires_at > now()`;
  }

  /** The checks of a password change, in order: a credential, the current password, no reset. */
  private checkCurrentPassword(
    userId: string,
    credential: Credential | undefined,
    matches: boolean,
  ): void {
    const event = 'auth.password.change';
    if (credential === undefined) throw this.refused(event, 'PASSWORD_NOT_SET', userId);
    if (!matches) throw this.refused(event, 'INVALID_CREDENTIALS', userId);
    if (credential.requiresReset) throw this.refused(event, 'PASSWORD_RESET_REQUIRED', userId);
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

/** One SESSION_REVOKED event per session a credential change revoked. */
const sessionEvents = (userId: string, sessionIds: readonly string[]): SecurityEvent[] =>
  sessionIds.map((sessionId) => ({ type: 'SESSION_REVOKED', userId, sessionId }));
