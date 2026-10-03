// Email verification (B1.6, PRD FR-01, System Design §8.1). The token from the
// link is looked up by its verifier and consumed with a conditional update in
// the same transaction that sets `email_verified_at`. Two verifications of one
// token serialize on the token row: the second re-checks `consumed_at IS NULL`
// after the first commits and matches nothing. An unknown, expired or consumed
// token (or one of another purpose) gets the one generic INVALID_TOKEN error.
import { Inject, Injectable } from '@nestjs/common';

import { PRISMA_CLIENT } from '../database/database.module.js';
import type { PrismaClient } from '../database/prisma-client.js';
import { runInTransaction, type TransactionOptions } from '../database/transaction.js';
import { ApiError } from '../http/api-error.js';
import { verifierOf } from '../identity/token-derivation.js';

@Injectable()
export class EmailVerificationService {
  constructor(@Inject(PRISMA_CLIENT) private readonly db: PrismaClient) {}

  async verify(token: string, options: TransactionOptions = {}): Promise<void> {
    const verifier = verifierOf(token);
    const verified = await runInTransaction(
      this.db,
      async (tx) => {
        const consumed = await tx.db.$queryRaw<{ user_id: string }[]>`
          UPDATE auth_tokens SET consumed_at = now()
          WHERE token_verifier = ${verifier}
            AND purpose = 'EMAIL_VERIFICATION'::auth_token_purpose
            AND consumed_at IS NULL
            AND expires_at > now()
          RETURNING user_id::text AS user_id`;
        const row = consumed[0];
        if (row === undefined) return false;
        await tx.db.$executeRaw`
          UPDATE users
          SET email_verified_at = COALESCE(email_verified_at, now()), updated_at = now()
          WHERE id = ${row.user_id}::uuid`;
        return true;
      },
      options,
    );
    if (!verified) throw new ApiError('INVALID_TOKEN');
  }
}
