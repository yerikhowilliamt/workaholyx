// Email/password registration (B1.6, PRD FR-01, ERD §2.1). One transaction
// creates the user (email not verified), the password credential, an
// EMAIL_VERIFICATION token (System Design §6.2: 24 hours, stored as a verifier
// with its key version, D-21) and one SEND_EMAIL job carrying only the token
// row ID. Nothing is sent inline: the worker delivers the link. An address that
// already has an account gets the same answer and creates nothing.
import { Inject, Injectable } from '@nestjs/common';
import type { RegisterRequest } from '@workaholyx/contracts';

import { CONFIGURED_VALUES } from '../config/config.module.js';
import type { ConfiguredValues } from '../config/configured-values.js';
import { PRISMA_CLIENT } from '../database/database.module.js';
import type { PrismaClient } from '../database/prisma-client.js';
import { runInTransaction, type TransactionOptions } from '../database/transaction.js';
import { uuidv7 } from '../database/uuidv7.js';
import { authTokenEmailJob } from '../email/auth-token-email.js';
import { PasswordHasher } from '../identity/password-hasher.js';
import { TokenDerivation, verifierOf } from '../identity/token-derivation.js';
import { enqueueJob } from '../jobs/enqueue-job.js';

export interface RegistrationOutcome {
  /** Internal only: the HTTP response is the same either way. */
  readonly created: boolean;
}

@Injectable()
export class RegistrationService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly db: PrismaClient,
    @Inject(CONFIGURED_VALUES) private readonly configured: ConfiguredValues,
    private readonly hasher: PasswordHasher,
    private readonly tokens: TokenDerivation,
  ) {}

  async register(
    input: RegisterRequest,
    options: TransactionOptions = {},
  ): Promise<RegistrationOutcome> {
    // Hashed before the address is looked up, also when it already has an
    // account, so both answers cost the same Argon2id work.
    const passwordHash = await this.hasher.hash(input.password);
    return runInTransaction(
      this.db,
      async (tx) => {
        const userId = uuidv7();
        // ON CONFLICT instead of a caught unique violation, so the transaction
        // is never aborted (ERR-009). A concurrent registration of the same
        // address waits here for the other transaction, then creates nothing.
        const inserted = await tx.db.$queryRaw<{ id: string }[]>`
          INSERT INTO users (id, email, name, updated_at)
          VALUES (${userId}::uuid, ${input.email}, ${input.name}, now())
          ON CONFLICT (email) DO NOTHING
          RETURNING id::text AS id`;
        if (inserted.length === 0) return { created: false };

        await tx.db.$executeRaw`
          INSERT INTO password_credentials (user_id, password_hash, updated_at)
          VALUES (${userId}::uuid, ${passwordHash}, now())`;

        const tokenId = uuidv7();
        const keyVersion = this.tokens.currentKeyVersion;
        const verifier = verifierOf(
          this.tokens.deriveToken(keyVersion, 'EMAIL_VERIFICATION', tokenId),
        );
        const lifetime = `${String(this.configured.tokens.emailVerificationMs)} milliseconds`;
        await tx.db.$executeRaw`
          INSERT INTO auth_tokens (id, user_id, purpose, token_verifier, token_key_version, expires_at)
          VALUES (${tokenId}::uuid, ${userId}::uuid, 'EMAIL_VERIFICATION'::auth_token_purpose,
                  ${verifier}, ${keyVersion}, now() + ${lifetime}::interval)`;

        await enqueueJob(tx, authTokenEmailJob(tokenId));
        return { created: true };
      },
      options,
    );
  }
}
