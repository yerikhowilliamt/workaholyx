// Google sign-in and registration (B1.12, PRD FR-01 and AC-31, System Design
// §8.1, ERD §2.1). The ID token is verified first (signature, issuer,
// audience, expiry: `GoogleIdTokenVerifier`). Then, in one transaction:
// - a Google subject already linked to an account signs that account in,
//   whatever the token's `email` claim says (or whether it has one);
// - an unlinked subject whose email address no account uses creates a user
//   without a password credential and its `GoogleIdentity`, and signs it in;
//   a missing address, or one that breaks the account email rule, is
//   GOOGLE_TOKEN_INVALID here and only here;
// - an unlinked subject whose email address an account already uses is
//   refused with GOOGLE_ACCOUNT_LINK_REQUIRED: accounts are never merged by
//   email; the user signs in to that account and links Google from it (B1.13).
// Every sign-in creates a new session and revokes the one the request carried
// (rotation, System Design §6.2), as password sign-in does.
//
// The email address of a new account counts as verified only when Google says
// it is (`email_verified`) and the address is Google-hosted: a gmail.com
// address or a token with the `hd` (Google Workspace) claim (B1 micro-tasks §1
// point 3; Google's verification guide). Otherwise `email_verified_at` stays
// NULL and the same transaction creates an EMAIL_VERIFICATION token and a
// SEND_EMAIL job, verified through the B1.6 route. Such an account can use the
// application through Google; accepting an invitation requires a verified email
// (FR-02, checked by B1.22).
//
// Two first sign-ins with one subject: both try to insert the user with the same
// email address, so the second waits on the unique index of `users.email` until
// the first commits, inserts nothing, then finds the subject linked and signs in
// as that account. If the two tokens carried different addresses, the second
// waits on `google_identities.provider_subject` instead; it then rolls back its
// new user and runs once more, finding the subject linked.
import { Inject, Injectable } from '@nestjs/common';
import { createEmailSchema } from '@workaholyx/contracts';

import { CONFIGURED_VALUES } from '../config/config.module.js';
import type { ConfiguredValues } from '../config/configured-values.js';
import { PRISMA_CLIENT } from '../database/database.module.js';
import type { PrismaClient } from '../database/prisma-client.js';
import {
  runInTransaction,
  type Transaction,
  type TransactionOptions,
} from '../database/transaction.js';
import { uuidv7 } from '../database/uuidv7.js';
import { authTokenEmailJob } from '../email/auth-token-email.js';
import { ApiError } from '../http/api-error.js';
import {
  type GoogleIdTokenClaims,
  GoogleIdTokenVerifier,
} from '../identity/google-id-token-verifier.js';
import { TokenDerivation } from '../identity/token-derivation.js';
import { enqueueJob } from '../jobs/enqueue-job.js';
import { ACCOUNT_LIMITS } from './account-limits.js';
import { insertAuthToken } from './auth-token-rows.js';
import type { SignedIn } from './login.service.js';
import { SessionService } from './session.service.js';

const EMAIL = createEmailSchema(ACCOUNT_LIMITS);

/** The domain whose addresses Google owns outright (point 3). */
const GMAIL_DOMAIN = 'gmail.com';

export interface GoogleSignedIn extends SignedIn {
  /** Internal: whether this sign-in created the account. The response does not say. */
  readonly created: boolean;
}

/** The validated address of a token's `email` claim, or `undefined` when it is missing or breaks the email rule. */
export function googleEmail(claims: GoogleIdTokenClaims): string | undefined {
  if (claims.email === undefined) return undefined;
  const parsed = EMAIL.safeParse(claims.email);
  return parsed.success ? parsed.data : undefined;
}

/**
 * The name of a new Google account: the `name` claim, trimmed; without one (or
 * when it is blank), the part of the email address before the `@`. Cut to
 * `maxLength` code points (System Design §6.2 user name), then trimmed again.
 */
export function googleAccountName(
  name: string | undefined,
  email: string,
  maxLength: number,
): string {
  const given = name?.trim() ?? '';
  const base = given === '' ? email.slice(0, email.lastIndexOf('@')).trim() : given;
  return Array.from(base).slice(0, maxLength).join('').trim();
}

/** Point 3: Google vouches for the address and the address is Google-hosted. */
export function emailVerifiedByGoogle(claims: GoogleIdTokenClaims, email: string): boolean {
  if (!claims.emailVerified) return false;
  const domain = email.slice(email.lastIndexOf('@') + 1).toLowerCase();
  return domain === GMAIL_DOMAIN || claims.hostedDomain !== undefined;
}

/** The new user of this attempt lost the subject to a concurrent sign-in: roll back, run again. */
class SubjectLinkedConcurrently extends Error {
  override readonly name = 'SubjectLinkedConcurrently';
}

/** What an unlinked subject's account would be created with: a valid address. */
interface NewAccount {
  email: string;
  name: string;
  verified: boolean;
}

interface LinkedAccount {
  id: string;
  email: string;
  name: string;
}

@Injectable()
export class GoogleSignInService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly db: PrismaClient,
    @Inject(CONFIGURED_VALUES) private readonly configured: ConfiguredValues,
    private readonly verifier: GoogleIdTokenVerifier,
    private readonly tokens: TokenDerivation,
    private readonly sessions: SessionService,
  ) {}

  async signIn(
    idToken: string,
    presentedSecret: string | undefined,
    options: TransactionOptions = {},
  ): Promise<GoogleSignedIn> {
    const claims = await this.verifier.verify(idToken);
    if (claims === undefined) throw new ApiError('GOOGLE_TOKEN_INVALID');
    // Checked only when the subject turns out to be unlinked (see the header).
    const email = googleEmail(claims);
    const account: NewAccount | undefined =
      email === undefined
        ? undefined
        : {
            email,
            name: googleAccountName(claims.name, email, ACCOUNT_LIMITS.nameMaxLength),
            verified: emailVerifiedByGoogle(claims, email),
          };

    try {
      return await this.attempt(claims.subject, account, presentedSecret, options);
    } catch (error) {
      if (!(error instanceof SubjectLinkedConcurrently)) throw error;
      return this.attempt(claims.subject, account, presentedSecret, options);
    }
  }

  private attempt(
    subject: string,
    account: NewAccount | undefined,
    presentedSecret: string | undefined,
    options: TransactionOptions,
  ): Promise<GoogleSignedIn> {
    return runInTransaction(
      this.db,
      async (tx) => {
        const linked = await linkedAccount(tx, subject);
        if (linked !== undefined) return this.signInAs(tx, linked, false, presentedSecret);
        if (account === undefined) throw new ApiError('GOOGLE_TOKEN_INVALID');
        const { email, name, verified } = account;

        const userId = uuidv7();
        // ON CONFLICT instead of a caught unique violation, so the transaction is
        // never aborted (ERR-009). A concurrent insert of the same address makes
        // this statement wait for that transaction, then insert nothing.
        const inserted = await tx.db.$queryRaw<{ id: string }[]>`
          INSERT INTO users (id, email, name, email_verified_at, updated_at)
          VALUES (${userId}::uuid, ${email}, ${name},
                  CASE WHEN ${verified} THEN now() END, now())
          ON CONFLICT (email) DO NOTHING
          RETURNING id::text AS id`;
        if (inserted.length === 0) {
          // A new statement sees what committed meanwhile: a concurrent first
          // sign-in with this subject may have created the account we waited on.
          const winner = await linkedAccount(tx, subject);
          if (winner !== undefined) return this.signInAs(tx, winner, false, presentedSecret);
          throw new ApiError('GOOGLE_ACCOUNT_LINK_REQUIRED');
        }

        const identity = await tx.db.$queryRaw<{ id: string }[]>`
          INSERT INTO google_identities (id, user_id, provider_subject, email_at_link)
          VALUES (${uuidv7()}::uuid, ${userId}::uuid, ${subject}, ${email})
          ON CONFLICT (provider_subject) DO NOTHING
          RETURNING id::text AS id`;
        if (identity.length === 0) throw new SubjectLinkedConcurrently();

        if (!verified) {
          const token = await insertAuthToken(
            tx,
            this.tokens,
            userId,
            'EMAIL_VERIFICATION',
            this.configured.tokens.emailVerificationMs,
          );
          await enqueueJob(tx, authTokenEmailJob(token.tokenId));
        }
        return this.signInAs(tx, { id: userId, email, name }, true, presentedSecret);
      },
      options,
    );
  }

  private async signInAs(
    tx: Transaction,
    account: LinkedAccount,
    created: boolean,
    presentedSecret: string | undefined,
  ): Promise<GoogleSignedIn> {
    await this.sessions.revokePresented(tx, presentedSecret);
    const session = await this.sessions.create(tx, account.id);
    return {
      user: { userId: account.id, name: account.name, email: account.email },
      sessionId: session.sessionId,
      secret: session.secret,
      created,
    };
  }
}

async function linkedAccount(tx: Transaction, subject: string): Promise<LinkedAccount | undefined> {
  const rows = await tx.db.$queryRaw<LinkedAccount[]>`
    SELECT u.id::text AS id, u.email::text AS email, u.name
    FROM google_identities g JOIN users u ON u.id = g.user_id
    WHERE g.provider_subject = ${subject}`;
  return rows[0];
}
