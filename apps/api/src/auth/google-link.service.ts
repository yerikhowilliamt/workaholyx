// Explicit Google linking (B1.13, PRD FR-01 and AC-31, System Design §8.1,
// §6.2, §5.4.4, ERD §2.1). Linking needs access to the existing account (the
// signed-in session; no re-authentication, a choice reported in the handoff)
// and a verified Google sign-in bound to this linking flow:
// - `start` creates a GOOGLE_LINK token for the signed-in user (10 minutes,
//   §6.2; derived from the server key and the row ID like the emailed tokens,
//   stored as a verifier). It is returned to the client, never emailed, with
//   its nonce, base64url(SHA-256(token)), which the web app passes to Google.
// - `complete` takes the token and the ID token. The ID token must verify and
//   carry that nonce, so a Google sign-in made outside this flow cannot be
//   used. Then, in one transaction: the token is consumed for the same user
//   (conditional consume), the `GoogleIdentity` is inserted, and the session is
//   rotated (§6.2: identifier rotated on linking Google). GOOGLE_LINKED and
//   SESSION_REVOKED for the replaced session are published after commit.
//
// A matching email address never links or merges anything: only the subject
// is stored, and `email_at_link` is informational. The two unique constraints
// of `google_identities` are the merge defense: a subject already linked to
// another account (`provider_subject`) and a second link for one account
// (`user_id`) are both refused; a concurrent link of the same subject waits on
// the first one's insert and is then refused. A refusal rolls everything back,
// including the token's consumption. Lock order: tokens → sessions (B1.11).
import { createHash, timingSafeEqual } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';
import type { GoogleLinkCompleteRequest } from '@workaholyx/contracts';

import { CONFIGURED_VALUES } from '../config/config.module.js';
import type { ConfiguredValues } from '../config/configured-values.js';
import { PRISMA_CLIENT } from '../database/database.module.js';
import type { PrismaClient } from '../database/prisma-client.js';
import { runInTransaction, type TransactionOptions } from '../database/transaction.js';
import { uuidv7 } from '../database/uuidv7.js';
import { ApiError } from '../http/api-error.js';
import { GoogleIdTokenVerifier } from '../identity/google-id-token-verifier.js';
import { TokenDerivation, verifierOf } from '../identity/token-derivation.js';
import { SecurityEvents } from '../security-events/security-events.service.js';
import { insertAuthToken } from './auth-token-rows.js';
import { googleEmail } from './google-sign-in.service.js';
import { type CreatedSession, type SessionContext, SessionService } from './session.service.js';

/** The nonce that binds a Google sign-in to a link token: base64url(SHA-256(token)). */
export function linkNonceFor(linkToken: string): string {
  return createHash('sha256').update(linkToken, 'utf8').digest('base64url');
}

function nonceMatches(nonce: string | undefined, linkToken: string): boolean {
  if (nonce === undefined) return false;
  const expected = Buffer.from(linkNonceFor(linkToken), 'utf8');
  const actual = Buffer.from(nonce, 'utf8');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export interface GoogleLinkStarted {
  /** Returned once to the client; never stored or logged. */
  readonly linkToken: string;
  readonly nonce: string;
  readonly expiresAt: Date;
}

@Injectable()
export class GoogleLinkService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly db: PrismaClient,
    @Inject(CONFIGURED_VALUES) private readonly configured: ConfiguredValues,
    private readonly verifier: GoogleIdTokenVerifier,
    private readonly tokens: TokenDerivation,
    private readonly sessions: SessionService,
    private readonly securityEvents: SecurityEvents,
  ) {}

  async start(session: SessionContext): Promise<GoogleLinkStarted> {
    const token = await runInTransaction(this.db, async (tx) => {
      const linked = await tx.db.$queryRaw<{ id: string }[]>`
        SELECT id::text AS id FROM google_identities WHERE user_id = ${session.userId}::uuid`;
      if (linked.length > 0) throw new ApiError('GOOGLE_ALREADY_LINKED');
      return insertAuthToken(
        tx,
        this.tokens,
        session.userId,
        'GOOGLE_LINK',
        this.configured.tokens.googleLinkStateMs,
      );
    });
    return {
      linkToken: token.token,
      nonce: linkNonceFor(token.token),
      expiresAt: token.expiresAt,
    };
  }

  /** Returns the new session that replaces `session`. */
  async complete(
    session: SessionContext,
    input: GoogleLinkCompleteRequest,
    options: TransactionOptions = {},
  ): Promise<CreatedSession> {
    const { userId } = session;
    const claims = await this.verifier.verify(input.idToken);
    if (claims === undefined || !nonceMatches(claims.nonce, input.linkToken)) {
      throw new ApiError('GOOGLE_TOKEN_INVALID');
    }
    const tokenVerifier = verifierOf(input.linkToken);

    return runInTransaction(
      this.db,
      async (tx) => {
        const consumed = await tx.db.$queryRaw<{ consumed_at: Date }[]>`
          UPDATE auth_tokens SET consumed_at = now()
          WHERE token_verifier = ${tokenVerifier}
            AND purpose = 'GOOGLE_LINK'::auth_token_purpose
            AND user_id = ${userId}::uuid
            AND consumed_at IS NULL
            AND expires_at > now()
          RETURNING consumed_at`;
        const occurredAt = consumed[0]?.consumed_at;
        if (occurredAt === undefined) throw new ApiError('INVALID_TOKEN');

        // ON CONFLICT instead of a caught unique violation (ERR-009); a
        // concurrent insert of the same subject or for the same user makes this
        // wait for that transaction, then insert nothing.
        const identityId = uuidv7();
        const inserted = await tx.db.$queryRaw<{ id: string }[]>`
          INSERT INTO google_identities (id, user_id, provider_subject, email_at_link)
          VALUES (${identityId}::uuid, ${userId}::uuid, ${claims.subject},
                  ${googleEmail(claims) ?? null})
          ON CONFLICT DO NOTHING
          RETURNING id::text AS id`;
        if (inserted.length === 0) {
          const own = await tx.db.$queryRaw<{ id: string }[]>`
            SELECT id::text AS id FROM google_identities WHERE user_id = ${userId}::uuid`;
          throw new ApiError(own.length > 0 ? 'GOOGLE_ALREADY_LINKED' : 'GOOGLE_IDENTITY_TAKEN');
        }

        // Rotation (§6.2). Signed out meanwhile: roll back rather than sign this browser in again.
        if (!(await this.sessions.revokeCurrent(tx, session.sessionId))) {
          throw new ApiError('UNAUTHENTICATED');
        }
        this.securityEvents.publishAfterCommit(tx, {
          type: 'GOOGLE_LINKED',
          userId,
          googleIdentityId: identityId,
          occurredAt,
        });
        return this.sessions.create(tx, userId);
      },
      options,
    );
  }
}
