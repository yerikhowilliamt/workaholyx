import { type CanActivate, Inject, Injectable } from '@nestjs/common';
import {
  emailSchema,
  type ErrorCode,
  type GoogleLinkStart,
  registerRequestSchema,
  TEXT_LIMITS,
} from '@workaholyx/contracts';
import type { JWTVerifyGetKey } from 'jose';
import { AppConfig } from '../../common/config/config.module';
import { PrismaService } from '../../common/database/prisma.service';
import { runInTransaction } from '../../common/database/transaction';
import { ApiException } from '../../common/http/exception.filter';
import { uuidv7 } from '../../common/ids/uuidv7';
import { ApiLogger } from '../../common/logging/logger.module';
import { SecurityJournal } from '../../common/storage/security-journal';
import type { Prisma } from '../../generated/prisma/client';
import { authEmailJob, enqueueJob } from '../jobs/job-queue';
import { AccountsService, type StartedSession } from './accounts.service';
import { consumeAuthToken, issueAuthToken } from './auth-tokens';
import { GOOGLE_KEY_SET, type GoogleClaims, verifyGoogleIdToken } from './google-id-token';
import { readSessionToken } from './session.guard';
import { createSession, type FoundSession, findSession, revokeSession } from './sessions';

// Google sign-in, sign-up and linking (PRD FR-01, System Design 8.1). Each action writes one log
// line with a fixed event, an outcome code and the user ID: never an email address, an ID token,
// a Google subject, a nonce or a cookie. A matching email never merges accounts.

type GoogleEvent = 'auth.google' | 'auth.google.link-start' | 'auth.google.link';

/** The session just started, and whether the call created the account (201) or not (200). */
export interface GoogleSignIn extends StartedSession {
  readonly created: boolean;
}

/** Thrown inside a sign-up whose Google account was linked by someone else in the meantime. */
class SubjectTaken extends Error {}

/**
 * Without GOOGLE_CLIENT_ID the Google routes do not exist: 404, after the global checks and
 * before the body is validated. The application parses every body first, so a body that is not
 * JSON still gets 400.
 */
@Injectable()
export class GoogleConfigured implements CanActivate {
  constructor(private readonly config: AppConfig) {}

  canActivate(): boolean {
    if (this.config.env.googleClientId === undefined) throw new ApiException('NOT_FOUND');
    return true;
  }
}

@Injectable()
export class GoogleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly logger: ApiLogger,
    private readonly accounts: AccountsService,
    private readonly journal: SecurityJournal,
    @Inject(GOOGLE_KEY_SET) private readonly keySet: JWTVerifyGetKey,
  ) {}

  /**
   * Signs in with a linked Google account, or signs up when neither the Google account nor its
   * email has an account. The ID token is verified before the transaction. `cookieHeader` is the
   * request's Cookie header: the valid session it names is revoked, as in a password sign-in.
   */
  async signIn(idToken: string, cookieHeader: string | undefined): Promise<GoogleSignIn> {
    const claims = await this.verify(idToken, 'ignored');
    if (claims === null) throw this.refused('auth.google', 'INVALID_CREDENTIALS', null);
    const presented = readSessionToken(cookieHeader);
    try {
      return await this.signInOnce(claims, presented);
    } catch (error) {
      if (!(error instanceof SubjectTaken)) throw error;
      // A link of this Google account committed while the sign-up waited for its identity row:
      // the sign-up is rolled back and this attempt finds the identity and signs in to it.
      return this.signInOnce(claims, presented);
    }
  }

  /** Issues a GOOGLE_LINK token; its text is the nonce of the Google authentication attempt. */
  async startLink(userId: string): Promise<GoogleLinkStart> {
    const event = 'auth.google.link-start';
    return runInTransaction(
      this.prisma,
      async ({ tx, afterCommit }) => {
        if (await this.isLinked(tx, userId)) {
          throw this.refused(event, 'GOOGLE_ALREADY_LINKED', userId);
        }
        const token = await issueAuthToken(tx, this.config, userId, 'GOOGLE_LINK');
        afterCommit(() => {
          this.log('info', event, 'OK', userId);
        });
        return { nonce: token.token, expiresAt: token.expiresAt.toISOString() };
      },
      { label: event },
    );
  }

  /**
   * Links the Google account of `idToken` to the signed-in user and rotates the session. The ID
   * token's nonce must be a usable GOOGLE_LINK token of this user, and the presented session must
   * still be valid under the lock. The user row is locked before the session and token rows; a
   * refusal rolls the transaction back, so the nonce stays usable.
   */
  async link(session: FoundSession, idToken: string): Promise<StartedSession> {
    const event = 'auth.google.link';
    const { userId, sessionId } = session;
    const claims = await this.verify(idToken, 'required');
    if (claims?.nonce == null) throw this.refused(event, 'INVALID_CREDENTIALS', userId);
    const nonce = claims.nonce;
    const email = this.normalizedEmail(claims);
    return runInTransaction(
      this.prisma,
      async ({ tx, lockRows, afterCommit }) => {
        await lockRows('entity', 'users', [userId], 'UPDATE');
        // The guard admitted this session before the lock; a password reset or a sign-out may
        // have revoked it since. Revoking it here, under the lock, answers as the guard would
        // have, and any refusal below rolls the revocation back with the rest.
        if (!(await revokeSession(tx, sessionId))) {
          throw this.refused(event, 'UNAUTHENTICATED', userId);
        }
        if (await this.isLinked(tx, userId)) {
          throw this.refused(event, 'GOOGLE_ALREADY_LINKED', userId);
        }
        if ((await consumeAuthToken(tx, nonce, 'GOOGLE_LINK', userId)) === null) {
          throw this.refused(event, 'TOKEN_INVALID', userId);
        }
        // The unique index on the subject decides, also under concurrency: a second user linking
        // the same Google account waits for the first one's transaction and inserts nothing.
        const inserted = await this.insertIdentity(tx, userId, claims.sub, email);
        if (!inserted) throw this.refused(event, 'GOOGLE_ACCOUNT_IN_USE', userId);
        const created = await createSession(tx, this.config, userId);
        const user = await this.accounts.currentUser(userId, tx);
        // The rotation of the session is not an event: the person keeps their access.
        afterCommit(async () => {
          this.log('info', event, 'OK', userId);
          await this.journal.record([{ type: 'GOOGLE_LINKED', userId }]);
        });
        return { user, session: created };
      },
      { label: event },
    );
  }

  private signInOnce(claims: GoogleClaims, presented: string | null): Promise<GoogleSignIn> {
    return runInTransaction(
      this.prisma,
      async ({ tx, lockRows, afterCommit }) => {
        const finish = async (userId: string, created: boolean): Promise<GoogleSignIn> => {
          const old = presented === null ? null : await findSession(tx, this.config, presented);
          if (old !== null) await revokeSession(tx, old.sessionId);
          const session = await createSession(tx, this.config, userId);
          const user = await this.accounts.currentUser(userId, tx);
          afterCommit(() => {
            this.log('info', 'auth.google', created ? 'SIGNED_UP' : 'SIGNED_IN', userId);
          });
          return { user, session, created };
        };
        const signInTo = async (userId: string): Promise<GoogleSignIn> => {
          // Held to COMMIT, as in a password sign-in: a credential change either waits for this
          // sign-in and then revokes its session, or has committed already.
          await lockRows('entity', 'users', [userId], 'SHARE');
          return finish(userId, false);
        };

        const linked = await this.userOfSubject(tx, claims.sub);
        if (linked !== null) return signInTo(linked);

        const email = this.normalizedEmail(claims);
        // An address that fails our email rules cannot become an account.
        if (email === null) {
          throw this.refused('auth.google', 'INVALID_CREDENTIALS', null, 'EMAIL_UNUSABLE');
        }

        const id = uuidv7();
        const verified =
          claims.emailVerified && (email.endsWith('@gmail.com') || claims.hd !== null);
        // The unique index on email decides, also under concurrency: a second sign-up waits for
        // the first one's transaction and inserts nothing once that has committed.
        const inserted = await tx.$queryRaw<{ id: string }[]>`
          INSERT INTO users (id, email, name, email_verified_at, updated_at)
          VALUES (${id}::uuid, ${email}, ${this.nameOf(claims, email)},
                  CASE WHEN ${verified}::boolean THEN now() END, now())
          ON CONFLICT (email) DO NOTHING
          RETURNING id`;
        if (inserted.length === 0) {
          // The email is taken. By the user a concurrent sign-up of this same Google account just
          // created: sign in to it. By anyone else: no merge.
          const created = await this.userOfSubject(tx, claims.sub);
          if (created !== null) return signInTo(created);
          throw this.refused('auth.google', 'EMAIL_ALREADY_REGISTERED', null);
        }
        if (!(await this.insertIdentity(tx, id, claims.sub, email))) throw new SubjectTaken();
        if (!verified) {
          const token = await issueAuthToken(tx, this.config, id, 'EMAIL_VERIFICATION');
          await enqueueJob(tx, authEmailJob(token.id));
        }
        return finish(id, true);
      },
      { label: 'auth.google' },
    );
  }

  private verify(idToken: string, nonce: 'required' | 'ignored'): Promise<GoogleClaims | null> {
    const clientId = this.config.env.googleClientId;
    if (clientId === undefined) throw new Error('GOOGLE_CLIENT_ID is not set.');
    return verifyGoogleIdToken(idToken, { keySet: this.keySet, clientId, nonce });
  }

  /** The Google email through the same rules as every other address; null if absent or refused. */
  private normalizedEmail(claims: GoogleClaims): string | null {
    const parsed = emailSchema.safeParse(claims.email);
    return parsed.success ? parsed.data : null;
  }

  /** The name claim through the registration rules, else the address's local part. */
  private nameOf(claims: GoogleClaims, email: string): string {
    const parsed = registerRequestSchema.shape.name.min(1).safeParse(claims.name);
    // The local part is not bounded by the email rules, the name is: cut it to the limit.
    return parsed.success
      ? parsed.data
      : (email.split('@')[0] ?? email).slice(0, TEXT_LIMITS.userName);
  }

  private async userOfSubject(tx: Prisma.TransactionClient, sub: string): Promise<string | null> {
    const [row] = await tx.$queryRaw<{ userId: string }[]>`
      SELECT user_id AS "userId" FROM google_identities WHERE provider_subject = ${sub}`;
    return row?.userId ?? null;
  }

  private async isLinked(tx: Prisma.TransactionClient, userId: string): Promise<boolean> {
    const [row] = await tx.$queryRaw<{ linked: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM google_identities WHERE user_id = ${userId}::uuid) AS linked`;
    return row?.linked === true;
  }

  /** Inserts the identity; false when the Google account already belongs to a user. */
  private async insertIdentity(
    tx: Prisma.TransactionClient,
    userId: string,
    sub: string,
    email: string | null,
  ): Promise<boolean> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO google_identities (id, user_id, provider_subject, email_at_link)
      VALUES (${uuidv7()}::uuid, ${userId}::uuid, ${sub}, ${email})
      ON CONFLICT (provider_subject) DO NOTHING
      RETURNING id`;
    return rows.length > 0;
  }

  /**
   * Logs the refusal and returns the exception to throw. The outcome is the error code unless
   * the route's answer hides a more precise reason.
   */
  private refused(
    event: GoogleEvent,
    code: ErrorCode,
    userId: string | null,
    outcome: string = code,
  ): ApiException {
    this.log('warn', event, outcome, userId);
    return new ApiException(code);
  }

  private log(
    level: 'info' | 'warn',
    event: GoogleEvent,
    outcome: string,
    userId: string | null,
  ): void {
    this.logger.write(level, { event, outcome, userId }, 'Account action');
  }
}
