// B1.6 email verification on real PostgreSQL (System Design §9.2): one success
// and one rejection when two verifications of one token race (barrier, waiting
// proven from pg_stat_activity and pg_locks, committed state inspected), and
// one generic error for an unknown, expired, consumed or foreign token. Tokens
// are aged by writing timestamps.
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';

import type { PrismaClient } from '../database/prisma-client.js';
import { uuidv7 } from '../database/uuidv7.js';
import type { AuthTokenPurpose } from '../generated/prisma/client.js';
import { ApiError } from '../http/api-error.js';
import { deriveTokenWith, verifierOf } from '../identity/token-derivation.js';
import { Barrier } from '../testing/barrier.js';
import { testTokenKeys } from '../testing/environment.js';
import { type AuthTestApp, call, startAuthApp } from '../testing/http/auth-test-app.js';
import { createWorkerClient } from '../testing/integration/database.js';
import { createAuthToken, createUser } from '../testing/integration/identity-factories.js';
import {
  backendPid,
  deferred,
  ungrantedLocks,
  waitForBackendBlockedBy,
} from '../testing/integration/postgres-locks.js';
import { EmailVerificationService } from './email-verification.service.js';

const HOUR_MS = 60 * 60 * 1000;

let db: PrismaClient;
let observer: PrismaClient;
let auth: AuthTestApp;

beforeAll(async () => {
  db = createWorkerClient();
  observer = createWorkerClient();
  auth = await startAuthApp();
});

afterEach(() => {
  auth.capture.clear();
});

afterAll(async () => {
  await auth.close();
  await db.$disconnect();
  await observer.$disconnect();
});

interface Issued {
  userId: string;
  tokenId: string;
  token: string;
}

/** A user with an unverified email and a token row written the way registration writes it. */
async function issue(
  overrides: { purpose?: AuthTokenPurpose; expiresAt?: Date; consumedAt?: Date } = {},
): Promise<Issued> {
  const user = await createUser(db);
  const tokenId = uuidv7();
  const purpose = overrides.purpose ?? 'EMAIL_VERIFICATION';
  const token = deriveTokenWith(testTokenKeys(), 1, purpose, tokenId);
  await createAuthToken(db, {
    id: tokenId,
    userId: user.id,
    purpose,
    tokenVerifier: new Uint8Array(verifierOf(token)),
    expiresAt: overrides.expiresAt ?? new Date(Date.now() + 24 * HOUR_MS),
    consumedAt: overrides.consumedAt ?? null,
  });
  return { userId: user.id, tokenId, token };
}

async function state(issued: Issued): Promise<{ consumed: boolean; verified: boolean }> {
  const rows = await observer.$queryRaw<{ consumed: boolean; verified: boolean }[]>`
    SELECT t.consumed_at IS NOT NULL AS consumed, u.email_verified_at IS NOT NULL AS verified
    FROM auth_tokens t JOIN users u ON u.id = t.user_id WHERE t.id = ${issued.tokenId}::uuid`;
  const row = rows[0];
  if (row === undefined) throw new Error('token not found');
  return row;
}

function verify(token: string) {
  return call(auth.baseUrl, 'POST', '/auth/verify-email', { body: { token } });
}

describe('POST /auth/verify-email', () => {
  it('consumes the token and verifies the email address in one transaction', async () => {
    const issued = await issue();
    const response = await verify(issued.token);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'verified' });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await state(issued)).toEqual({ consumed: true, verified: true });
  });

  it('gives exactly one success and one rejection when two verifications of one token race', async () => {
    const issued = await issue();
    const service = auth.app.get(EmailVerificationService);
    const barrier = new Barrier();
    const holder = deferred<number>();
    let outcomeB: unknown;
    try {
      // A consumes the token and pauses before COMMIT, holding the token row.
      const a = barrier.track(
        service.verify(issued.token, {
          hooks: {
            beforeCommit: async (tx) => {
              holder.resolve(await backendPid(tx.db));
              await barrier.arrive('A:before-commit');
            },
          },
        }),
      );
      await barrier.reached('A:before-commit');
      const holderPid = await holder.promise;

      const b = service.verify(issued.token).then(
        () => 'verified',
        (error: unknown) => error,
      );
      // B waits for A's row lock on the token (pg_stat_activity + pg_locks).
      const waiterPid = await waitForBackendBlockedBy(observer, holderPid);
      expect((await ungrantedLocks(observer, waiterPid)).length).toBeGreaterThan(0);
      // A has not committed: another connection still sees the token unused.
      expect(await state(issued)).toEqual({ consumed: false, verified: false });

      barrier.release('A:before-commit');
      await a;
      outcomeB = await b;
    } finally {
      barrier.releaseAll();
    }

    expect(outcomeB).toBeInstanceOf(ApiError);
    expect((outcomeB as ApiError).code).toBe('INVALID_TOKEN');
    expect(await state(issued)).toEqual({ consumed: true, verified: true });
    const rows = await db.$queryRaw<{ consumed_at: Date }[]>`
      SELECT consumed_at FROM auth_tokens WHERE id = ${issued.tokenId}::uuid`;
    expect(rows).toHaveLength(1);
  });

  it('answers an unknown, expired, consumed or foreign-purpose token with one generic error', async () => {
    const expired = await issue({ expiresAt: new Date(Date.now() - 1_000) });
    const consumed = await issue({ consumedAt: new Date(Date.now() - HOUR_MS) });
    const reset = await issue({
      purpose: 'PASSWORD_RESET',
      expiresAt: new Date(Date.now() + HOUR_MS),
    });
    const unknown = deriveTokenWith(testTokenKeys(), 1, 'EMAIL_VERIFICATION', uuidv7());

    const responses = await Promise.all(
      [expired.token, consumed.token, reset.token, unknown, 'not-even-a-token'].map(verify),
    );
    for (const response of responses) {
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({
        code: 'INVALID_TOKEN',
        message: 'The link is invalid, expired or already used.',
        details: [],
      });
    }
    // Apart from the request ID, the bodies are identical.
    const withoutIds = responses.map((r) => ({ ...(r.body as object), requestId: '' }));
    expect(new Set(withoutIds.map((body) => JSON.stringify(body))).size).toBe(1);

    expect(await state(expired)).toEqual({ consumed: false, verified: false });
    expect(await state(reset)).toEqual({ consumed: false, verified: false });
  });

  it('rejects a token whose expiry is exactly now (the boundary is exclusive)', async () => {
    const issued = await issue();
    await db.$executeRaw`UPDATE auth_tokens SET expires_at = now() WHERE id = ${issued.tokenId}::uuid`;
    expect((await verify(issued.token)).status).toBe(400);
  });

  it('rejects the second use of a token that already verified the address', async () => {
    const issued = await issue();
    expect((await verify(issued.token)).status).toBe(200);
    const second = await verify(issued.token);
    expect(second.status).toBe(400);
    expect(second.body).toMatchObject({ code: 'INVALID_TOKEN' });
  });

  it('never writes the token or its verifier to a log line or a response', async () => {
    const good = await issue();
    const bad = await issue({ expiresAt: new Date(Date.now() - 1_000) });
    const responses = [await verify(good.token), await verify(bad.token)];
    await auth.capture.waitFor((entry) => entry.res !== undefined && entry.errorCode !== undefined);

    const logs = auth.capture.raw();
    for (const issued of [good, bad]) {
      for (const secret of [issued.token, verifierOf(issued.token).toString('hex')]) {
        expect(logs).not.toContain(secret);
        for (const response of responses) expect(response.text).not.toContain(secret);
      }
    }
  });
});
