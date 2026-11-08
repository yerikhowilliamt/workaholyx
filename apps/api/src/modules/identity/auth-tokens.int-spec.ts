// Auth tokens on real PostgreSQL: what a row stores, expiry in database time, single use, and
// single use under concurrency, proven with the test barrier and pg_stat_activity (§9.2).
import { createSecretKey } from 'node:crypto';
import {
  backendPid,
  installBarrier,
  waitUntilBlocked,
  type Barrier,
} from '../../../test/support/barrier';
import { connectTestDatabase, type TestDatabase } from '../../../test/integration/database';
import { CONFIGURED_VALUES } from '../../common/config/configured-values';
import { runInTransaction } from '../../common/database/transaction';
import { uuidv7 } from '../../common/ids/uuidv7';
import { deriveEmailedToken, type TokenKeyRing } from '../../common/tokens/emailed-tokens';
import type { PrismaClient, Prisma } from '../../generated/prisma/client';
import {
  consumeAuthToken,
  issueAuthToken,
  type AuthTokenConfig,
  type AuthTokenPurpose,
} from './auth-tokens';

// Obviously fake keys; version 2 is current, so a stored version 1 would show.
const RING: TokenKeyRing = {
  currentVersion: 2,
  keys: [
    { version: 2, key: createSecretKey(Buffer.alloc(32, 0x22)) },
    { version: 1, key: createSecretKey(Buffer.alloc(32, 0x11)) },
  ],
};
const CONFIG: AuthTokenConfig = { env: { emailedTokenKeys: RING }, values: CONFIGURED_VALUES };

let db: TestDatabase;
let prisma: PrismaClient;
let barrier: Barrier | undefined;

beforeAll(async () => {
  db = await connectTestDatabase();
  prisma = db.prisma;
});

afterAll(async () => {
  await db.disconnect();
});

beforeEach(async () => {
  await db.reset();
});

afterEach(() => {
  barrier?.restore();
  barrier = undefined;
  jest.useRealTimers();
});

async function createUser(): Promise<string> {
  const id = uuidv7();
  await prisma.user.create({ data: { id, email: `user-${id}@example.test`, name: 'Test User' } });
  return id;
}

function inTransaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return runInTransaction(prisma, ({ tx }) => work(tx), { label: 'test.auth-tokens' });
}

interface StoredToken {
  purpose: AuthTokenPurpose;
  version: number;
  lifetimeSeconds: number;
  expiresAt: Date;
  consumedAt: Date | null;
}

// lifetimeSeconds is exact, not rounded: created_at is the transaction's now(), so any fraction
// of a second would mean that expires_at did not come from database time.
async function stored(id: string): Promise<StoredToken> {
  const [row] = await prisma.$queryRaw<StoredToken[]>`
    SELECT purpose::text AS purpose, token_key_version AS version,
           extract(epoch FROM expires_at - created_at)::float8 AS "lifetimeSeconds",
           expires_at AS "expiresAt", consumed_at AS "consumedAt"
      FROM auth_tokens WHERE id = ${id}::uuid`;
  if (row === undefined) throw new Error('No auth token row.');
  return row;
}

/** Re-derives a row's token from what the row stores, as the worker does. */
async function tokenOf(id: string): Promise<string> {
  const row = await stored(id);
  return deriveEmailedToken(RING, row.version, row.purpose, id);
}

describe('issueAuthToken', () => {
  it.each([
    ['EMAIL_VERIFICATION', 86_400],
    ['PASSWORD_RESET', 3_600],
  ] as const)(
    'stores a %s token under a UUIDv7 ID with its verifier and key version, never the token, expiring after %i s',
    async (purpose, lifetime) => {
      const userId = await createUser();
      const issued = await inTransaction((tx) => issueAuthToken(tx, CONFIG, userId, purpose));
      expect('token' in issued).toBe(false);
      expect(issued.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      const token = await tokenOf(issued.id);

      // PostgreSQL hashes the token itself, independently of the code under test.
      const [check] = await prisma.$queryRaw<{ verifierMatches: boolean; tokenAbsent: boolean }[]>`
        SELECT token_verifier = sha256(convert_to(${token}, 'UTF8')) AS "verifierMatches",
               strpos(t::text, ${token}) = 0 AS "tokenAbsent"
          FROM auth_tokens t WHERE id = ${issued.id}::uuid`;
      expect(check).toEqual({ verifierMatches: true, tokenAbsent: true });

      const row = await stored(issued.id);
      expect(row).toMatchObject({
        purpose,
        version: 2,
        lifetimeSeconds: lifetime,
        consumedAt: null,
      });
      expect(row.expiresAt).toEqual(issued.expiresAt);
    },
  );

  it('returns the GOOGLE_LINK token, derived from the row, expiring after 600 s', async () => {
    const userId = await createUser();
    const issued = await inTransaction((tx) => issueAuthToken(tx, CONFIG, userId, 'GOOGLE_LINK'));

    expect(issued.token).toBe(await tokenOf(issued.id));
    const [check] = await prisma.$queryRaw<{ verifierMatches: boolean }[]>`
      SELECT token_verifier = sha256(convert_to(${issued.token}, 'UTF8')) AS "verifierMatches"
        FROM auth_tokens WHERE id = ${issued.id}::uuid`;
    expect(check?.verifierMatches).toBe(true);
    expect(await stored(issued.id)).toMatchObject({ version: 2, lifetimeSeconds: 600 });
  });

  it('takes each lifetime from the config it is given', async () => {
    const userId = await createUser();
    const config: AuthTokenConfig = {
      env: { emailedTokenKeys: RING },
      values: {
        tokens: {
          ...CONFIGURED_VALUES.tokens,
          emailVerificationSeconds: 1_111,
          passwordResetSeconds: 2_222,
          googleLinkStateSeconds: 3_333,
        },
      },
    };
    const ids = await inTransaction(async (tx) => [
      (await issueAuthToken(tx, config, userId, 'EMAIL_VERIFICATION')).id,
      (await issueAuthToken(tx, config, userId, 'PASSWORD_RESET')).id,
      (await issueAuthToken(tx, config, userId, 'GOOGLE_LINK')).id,
    ]);

    const lifetimes: number[] = [];
    for (const id of ids) lifetimes.push((await stored(id)).lifetimeSeconds);
    expect(lifetimes).toEqual([1_111, 2_222, 3_333]);
  });

  it('leaves earlier tokens of the same user and purpose valid', async () => {
    const userId = await createUser();
    const first = await inTransaction((tx) =>
      issueAuthToken(tx, CONFIG, userId, 'EMAIL_VERIFICATION'),
    );
    const second = await inTransaction((tx) =>
      issueAuthToken(tx, CONFIG, userId, 'EMAIL_VERIFICATION'),
    );
    const [firstToken, secondToken] = [await tokenOf(first.id), await tokenOf(second.id)];

    await expect(
      inTransaction((tx) => consumeAuthToken(tx, firstToken, 'EMAIL_VERIFICATION')),
    ).resolves.toBe(userId);
    await expect(
      inTransaction((tx) => consumeAuthToken(tx, secondToken, 'EMAIL_VERIFICATION')),
    ).resolves.toBe(userId);
  });
});

describe('consumeAuthToken', () => {
  it('consumes a token once; a second consumption gives nothing', async () => {
    const userId = await createUser();
    const { id } = await inTransaction((tx) =>
      issueAuthToken(tx, CONFIG, userId, 'PASSWORD_RESET'),
    );
    const token = await tokenOf(id);

    await expect(
      inTransaction((tx) => consumeAuthToken(tx, token, 'PASSWORD_RESET')),
    ).resolves.toBe(userId);
    expect((await stored(id)).consumedAt).toBeInstanceOf(Date);
    await expect(
      inTransaction((tx) => consumeAuthToken(tx, token, 'PASSWORD_RESET')),
    ).resolves.toBeNull();
  });

  it('gives nothing for an expired token and leaves it unconsumed', async () => {
    const userId = await createUser();
    const { id } = await inTransaction((tx) =>
      issueAuthToken(tx, CONFIG, userId, 'EMAIL_VERIFICATION'),
    );
    await prisma.$executeRaw`
      UPDATE auth_tokens SET expires_at = now() - interval '1 second' WHERE id = ${id}::uuid`;

    await expect(
      inTransaction(async (tx) => consumeAuthToken(tx, await tokenOf(id), 'EMAIL_VERIFICATION')),
    ).resolves.toBeNull();
    expect((await stored(id)).consumedAt).toBeNull();
  });

  it('compares expiry in database time, whatever the application clock says', async () => {
    const userId = await createUser();
    const valid = await inTransaction((tx) => issueAuthToken(tx, CONFIG, userId, 'PASSWORD_RESET'));
    const expired = await inTransaction((tx) =>
      issueAuthToken(tx, CONFIG, userId, 'PASSWORD_RESET'),
    );
    await prisma.$executeRaw`
      UPDATE auth_tokens SET expires_at = now() - interval '1 second' WHERE id = ${expired.id}::uuid`;
    const [validToken, expiredToken] = [await tokenOf(valid.id), await tokenOf(expired.id)];

    // Only Date is faked; Prisma and pg keep real timers. Two days ahead, the application clock
    // would call the valid token expired; two days behind, it would call the expired one valid.
    const twoDaysMs = 2 * 86_400_000;
    const realNow = Date.now();
    jest.useFakeTimers({
      now: realNow + twoDaysMs,
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'requestAnimationFrame',
        'cancelAnimationFrame',
        'requestIdleCallback',
        'cancelIdleCallback',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
    await expect(
      inTransaction((tx) => consumeAuthToken(tx, validToken, 'PASSWORD_RESET')),
    ).resolves.toBe(userId);

    jest.setSystemTime(realNow - twoDaysMs);
    await expect(
      inTransaction((tx) => consumeAuthToken(tx, expiredToken, 'PASSWORD_RESET')),
    ).resolves.toBeNull();
    expect((await stored(expired.id)).consumedAt).toBeNull();
  });

  it('gives nothing for the wrong purpose and leaves the token usable', async () => {
    const userId = await createUser();
    const { id } = await inTransaction((tx) =>
      issueAuthToken(tx, CONFIG, userId, 'PASSWORD_RESET'),
    );
    const token = await tokenOf(id);

    await expect(
      inTransaction((tx) => consumeAuthToken(tx, token, 'EMAIL_VERIFICATION')),
    ).resolves.toBeNull();
    await expect(
      inTransaction((tx) => consumeAuthToken(tx, token, 'PASSWORD_RESET')),
    ).resolves.toBe(userId);
  });

  it("gives nothing for another user's GOOGLE_LINK token and leaves it usable", async () => {
    const [owner, other] = [await createUser(), await createUser()];
    const { token } = await inTransaction((tx) => issueAuthToken(tx, CONFIG, owner, 'GOOGLE_LINK'));

    await expect(
      inTransaction((tx) => consumeAuthToken(tx, token, 'GOOGLE_LINK', other)),
    ).resolves.toBeNull();
    await expect(
      inTransaction((tx) => consumeAuthToken(tx, token, 'GOOGLE_LINK', owner)),
    ).resolves.toBe(owner);
  });

  it('gives nothing for a malformed token', async () => {
    const userId = await createUser();
    const { id } = await inTransaction((tx) =>
      issueAuthToken(tx, CONFIG, userId, 'EMAIL_VERIFICATION'),
    );
    const token = await tokenOf(id);

    for (const malformed of ['', 'short', `${token}A`, `${token.slice(0, 42)}=`]) {
      await expect(
        inTransaction((tx) => consumeAuthToken(tx, malformed, 'EMAIL_VERIFICATION')),
      ).resolves.toBeNull();
    }
    expect((await stored(id)).consumedAt).toBeNull();
  });

  it('lets exactly one of two concurrent consumptions commit', async () => {
    const userId = await createUser();
    const { id } = await inTransaction((tx) =>
      issueAuthToken(tx, CONFIG, userId, 'PASSWORD_RESET'),
    );
    const token = await tokenOf(id);

    barrier = installBarrier();
    const firstHolds = barrier.checkpoint('first consumed', 'beforeCommit', {
      label: 'test.first',
    });
    const firstPid = Promise.withResolvers<number>();
    const secondPid = Promise.withResolvers<number>();
    const firstNow = Promise.withResolvers<Date>();

    const first = runInTransaction(
      prisma,
      async ({ tx }) => {
        firstPid.resolve(await backendPid(tx));
        const [row] = await tx.$queryRaw<{ now: Date }[]>`SELECT now() AS now`;
        if (row !== undefined) firstNow.resolve(row.now);
        return consumeAuthToken(tx, token, 'PASSWORD_RESET');
      },
      { label: 'test.first' },
    );
    await firstHolds.reached; // the first has updated the row and is paused before COMMIT

    const second = runInTransaction(
      prisma,
      async ({ tx }) => {
        secondPid.resolve(await backendPid(tx));
        return consumeAuthToken(tx, token, 'PASSWORD_RESET');
      },
      { label: 'test.second' },
    );
    const wait = await waitUntilBlocked(prisma, await secondPid.promise);
    expect(wait.blockingPids).toEqual([await firstPid.promise]);

    firstHolds.release();
    await expect(first).resolves.toBe(userId);
    await expect(second).resolves.toBeNull();

    // Committed state, read by a fresh query: consumed once, at the first transaction's time.
    const [committed] = await prisma.$queryRaw<{ consumedAt: Date | null; rows: number }[]>`
      SELECT max(consumed_at) AS "consumedAt", count(*)::integer AS rows
        FROM auth_tokens WHERE user_id = ${userId}::uuid`;
    expect(committed).toEqual({ consumedAt: await firstNow.promise, rows: 1 });
  });
});
