// Forgotten-password recovery (B1.11, PRD FR-01, System Design §6.2, §8.1,
// §5.4.4, ERD §2.1).
//
// Request: when the address belongs to an account with a password credential,
// one transaction creates a PASSWORD_RESET token (1 hour, §6.2; stored as the
// verifier of the D-21 token with its key version) and one SEND_EMAIL job
// carrying only the token row ID, so the worker sends the link and a retried
// job sends the same link. An unknown address and a Google-only account (no
// credential) create nothing; the caller answers all three identically. Older
// reset tokens stay valid until they expire or one token is used.
//
// Confirm: in one transaction, locks the credential (the order change and
// sign-in use too: credential, then tokens, then sessions), consumes the token
// with a conditional update (unused, unexpired), sets the new hash, clears
// `requires_reset`, consumes the user's other unused reset tokens and revokes
// every session of the user; PASSWORD_RESET and SESSION_REVOKED are published
// after commit. Two confirmations of one token serialize on the credential
// row; the second then finds the token consumed. An unknown, expired or
// consumed token gets the one generic INVALID_TOKEN error. The email address
// is not marked verified: a reset proves the mailbox, but nothing specifies
// that effect (PRD §8.1).
import { Inject, Injectable } from '@nestjs/common';

import { CONFIGURED_VALUES } from '../config/config.module.js';
import type { ConfiguredValues } from '../config/configured-values.js';
import { PRISMA_CLIENT } from '../database/database.module.js';
import type { PrismaClient } from '../database/prisma-client.js';
import { runInTransaction, type TransactionOptions } from '../database/transaction.js';
import { uuidv7 } from '../database/uuidv7.js';
import { authTokenEmailJob } from '../email/auth-token-email.js';
import { ApiError } from '../http/api-error.js';
import { PasswordHasher } from '../identity/password-hasher.js';
import { TokenDerivation, verifierOf } from '../identity/token-derivation.js';
import { enqueueJob } from '../jobs/enqueue-job.js';
import { SecurityEvents } from '../security-events/security-events.service.js';
import { SessionService } from './session.service.js';

export interface ResetRequestOutcome {
  /** Internal only: the HTTP response is the same either way. */
  readonly sent: boolean;
}

@Injectable()
export class PasswordResetService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly db: PrismaClient,
    @Inject(CONFIGURED_VALUES) private readonly configured: ConfiguredValues,
    private readonly hasher: PasswordHasher,
    private readonly tokens: TokenDerivation,
    private readonly sessions: SessionService,
    private readonly securityEvents: SecurityEvents,
  ) {}

  async request(email: string, options: TransactionOptions = {}): Promise<ResetRequestOutcome> {
    return runInTransaction(
      this.db,
      async (tx) => {
        const accounts = await tx.db.$queryRaw<{ id: string }[]>`
          SELECT u.id::text AS id
          FROM users u JOIN password_credentials c ON c.user_id = u.id
          WHERE u.email = ${email}`;
        const account = accounts[0];
        if (account === undefined) return { sent: false };

        const tokenId = uuidv7();
        const keyVersion = this.tokens.currentKeyVersion;
        const verifier = verifierOf(this.tokens.deriveToken(keyVersion, 'PASSWORD_RESET', tokenId));
        const lifetime = `${String(this.configured.tokens.passwordResetMs)} milliseconds`;
        await tx.db.$executeRaw`
          INSERT INTO auth_tokens (id, user_id, purpose, token_verifier, token_key_version, expires_at)
          VALUES (${tokenId}::uuid, ${account.id}::uuid, 'PASSWORD_RESET'::auth_token_purpose,
                  ${verifier}, ${keyVersion}, now() + ${lifetime}::interval)`;
        await enqueueJob(tx, authTokenEmailJob(tokenId));
        return { sent: true };
      },
      options,
    );
  }

  async confirm(
    token: string,
    newPassword: string,
    options: TransactionOptions = {},
  ): Promise<void> {
    // Hashed before the transaction, so no lock is held during Argon2id.
    const passwordHash = await this.hasher.hash(newPassword);
    const verifier = verifierOf(token);
    const reset = await runInTransaction(
      this.db,
      async (tx) => {
        const owners = await tx.db.$queryRaw<{ user_id: string }[]>`
          SELECT user_id::text AS user_id FROM auth_tokens
          WHERE token_verifier = ${verifier} AND purpose = 'PASSWORD_RESET'::auth_token_purpose`;
        const userId = owners[0]?.user_id;
        if (userId === undefined) return false;

        const credentials = await tx.db.$queryRaw<{ user_id: string }[]>`
          SELECT user_id::text AS user_id FROM password_credentials
          WHERE user_id = ${userId}::uuid FOR UPDATE`;
        // Reset tokens are issued only for accounts with a password; credentials are never deleted.
        if (credentials.length === 0) return false;

        const consumed = await tx.db.$queryRaw<{ id: string }[]>`
          UPDATE auth_tokens SET consumed_at = now()
          WHERE token_verifier = ${verifier}
            AND purpose = 'PASSWORD_RESET'::auth_token_purpose
            AND user_id = ${userId}::uuid
            AND consumed_at IS NULL
            AND expires_at > now()
          RETURNING id::text AS id`;
        if (consumed.length === 0) return false;

        const updated = await tx.db.$queryRaw<{ updated_at: Date }[]>`
          UPDATE password_credentials
          SET password_hash = ${passwordHash}, requires_reset = false, updated_at = now()
          WHERE user_id = ${userId}::uuid
          RETURNING updated_at`;
        await tx.db.$executeRaw`
          UPDATE auth_tokens SET consumed_at = now()
          WHERE user_id = ${userId}::uuid
            AND purpose = 'PASSWORD_RESET'::auth_token_purpose
            AND consumed_at IS NULL`;
        await this.sessions.revokeAllExcept(tx, userId, null);
        const occurredAt = updated[0]?.updated_at;
        if (occurredAt === undefined) throw new Error('The locked credential was not updated');
        this.securityEvents.publishAfterCommit(tx, { type: 'PASSWORD_RESET', userId, occurredAt });
        return true;
      },
      options,
    );
    if (!reset) throw new ApiError('INVALID_TOKEN');
  }
}
