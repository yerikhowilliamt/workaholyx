// Sessions on real PostgreSQL: what a row stores, lifetimes and the touch throttle in database
// time (times moved with SQL, never with sleeps), revocation of one session and of a user's
// sessions except one (V-09, session clause).
import { connectTestDatabase, type TestDatabase } from '../../../test/integration/database';
import { CONFIGURED_VALUES } from '../../common/config/configured-values';
import { runInTransaction } from '../../common/database/transaction';
import { uuidv7 } from '../../common/ids/uuidv7';
import type { Prisma, PrismaClient } from '../../generated/prisma/client';
import {
  createSession,
  findSession,
  revokeSession,
  revokeUserSessions,
  touchSession,
  type SessionConfig,
} from './sessions';

jest.setTimeout(30_000);

const CONFIG: SessionConfig = { values: CONFIGURED_VALUES };
const ABSOLUTE = CONFIGURED_VALUES.sessions.absoluteExpirySeconds;
const IDLE = CONFIGURED_VALUES.sessions.idleExpirySeconds;
// Two hours: longer than the touch interval, far shorter than the default idle lifetime.
const TWO_HOUR_IDLE: SessionConfig = {
  values: { sessions: { ...CONFIGURED_VALUES.sessions, idleExpirySeconds: 7_200 } },
};

let db: TestDatabase;
let prisma: PrismaClient;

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
  jest.useRealTimers();
});

async function createUser(verified = true): Promise<string> {
  const id = uuidv7();
  await prisma.user.create({
    data: {
      id,
      email: `user-${id}@example.test`,
      name: 'Test User',
      emailVerifiedAt: verified ? new Date() : null,
    },
  });
  return id;
}

function inTransaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return runInTransaction(prisma, ({ tx }) => work(tx), { label: 'test.sessions' });
}

const create = (userId: string) => inTransaction((tx) => createSession(tx, CONFIG, userId));
const find = (token: string) => inTransaction((tx) => findSession(tx, CONFIG, token));

interface StoredSession {
  lifetimeSeconds: number;
  lastSeenIsCreation: boolean;
  lastSeenAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
}

// lifetimeSeconds is exact, not rounded: created_at is the transaction's now(), so any fraction
// of a second would mean that expires_at did not come from database time.
async function stored(id: string): Promise<StoredSession> {
  const [row] = await prisma.$queryRaw<StoredSession[]>`
    SELECT extract(epoch FROM expires_at - created_at)::float8 AS "lifetimeSeconds",
           last_seen_at = created_at AS "lastSeenIsCreation",
           last_seen_at AS "lastSeenAt", expires_at AS "expiresAt", revoked_at AS "revokedAt"
      FROM sessions WHERE id = ${id}::uuid`;
  if (row === undefined) throw new Error('No session row.');
  return row;
}

/** Sets last_seen_at to `seconds` before the database's now(). */
async function lastSeenAgo(id: string, seconds: number): Promise<void> {
  await prisma.$executeRaw`
    UPDATE sessions SET last_seen_at = now() - ${seconds}::integer * interval '1 second'
     WHERE id = ${id}::uuid`;
}

/** Sets expires_at to `seconds` after the database's now() (negative: in the past). */
async function expiresIn(id: string, seconds: number): Promise<void> {
  await prisma.$executeRaw`
    UPDATE sessions SET expires_at = now() + ${seconds}::integer * interval '1 second'
     WHERE id = ${id}::uuid`;
}

describe('createSession', () => {
  it('stores the SHA-256 verifier of a 32-byte token under a UUIDv7 ID, never the token', async () => {
    const userId = await createUser();
    const session = await create(userId);

    expect(session.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(session.token, 'base64url')).toHaveLength(32);
    expect(session.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );

    // PostgreSQL hashes the token itself, independently of the code under test.
    const [check] = await prisma.$queryRaw<
      { userMatches: boolean; verifierMatches: boolean; tokenAbsent: boolean }[]
    >`
      SELECT user_id = ${userId}::uuid AS "userMatches",
             token_verifier = sha256(convert_to(${session.token}, 'UTF8')) AS "verifierMatches",
             strpos(s::text, ${session.token}) = 0 AS "tokenAbsent"
        FROM sessions s WHERE id = ${session.id}::uuid`;
    expect(check).toEqual({ userMatches: true, verifierMatches: true, tokenAbsent: true });
  });

  it('expires exactly the absolute lifetime after the creating transaction, last seen at its now()', async () => {
    const session = await create(await createUser());
    const row = await stored(session.id);
    expect(row).toMatchObject({
      lifetimeSeconds: ABSOLUTE,
      lastSeenIsCreation: true,
      revokedAt: null,
    });
    expect(row.expiresAt).toEqual(session.expiresAt);
    expect(ABSOLUTE).toBe(2_592_000);
  });

  it('takes the absolute lifetime from the config it is given', async () => {
    const userId = await createUser();
    const config: SessionConfig = {
      values: { sessions: { ...CONFIGURED_VALUES.sessions, absoluteExpirySeconds: 4_321 } },
    };
    const session = await inTransaction((tx) => createSession(tx, config, userId));
    expect((await stored(session.id)).lifetimeSeconds).toBe(4_321);
  });

  it('gives each session its own token', async () => {
    const userId = await createUser();
    const [first, second] = [await create(userId), await create(userId)];
    expect(first.token).not.toBe(second.token);
  });
});

describe('findSession', () => {
  it.each([
    ['verified', true],
    ['unverified', false],
  ])('finds a valid session with its user ID for a %s email', async (_name, verified) => {
    const userId = await createUser(verified);
    const session = await create(userId);
    await expect(find(session.token)).resolves.toEqual({
      sessionId: session.id,
      userId,
      emailVerified: verified,
    });
  });

  it('finds nothing for an unknown or malformed token', async () => {
    const session = await create(await createUser());
    const unknown = Buffer.alloc(32, 0x7e).toString('base64url');
    for (const token of [
      unknown,
      '',
      session.token.slice(1),
      `${session.token}A`,
      `${session.token.slice(0, 42)}=`,
      session.id,
    ]) {
      await expect(find(token)).resolves.toBeNull();
    }
  });

  it('finds nothing for a revoked session', async () => {
    const session = await create(await createUser());
    await inTransaction((tx) => revokeSession(tx, session.id));
    await expect(find(session.token)).resolves.toBeNull();
  });

  it('finds nothing past the absolute expiry, even when recently seen', async () => {
    const session = await create(await createUser());
    await expiresIn(session.id, 60);
    await expect(find(session.token)).resolves.not.toBeNull();
    await expiresIn(session.id, -1);
    await expect(find(session.token)).resolves.toBeNull();
  });

  it('finds nothing once idle for the idle lifetime', async () => {
    const session = await create(await createUser());
    await lastSeenAgo(session.id, IDLE - 60);
    await expect(find(session.token)).resolves.not.toBeNull();
    await lastSeenAgo(session.id, IDLE);
    await expect(find(session.token)).resolves.toBeNull();
    expect(IDLE).toBe(604_800);
  });

  it('takes the idle lifetime from the config it is given', async () => {
    const session = await create(await createUser());
    await lastSeenAgo(session.id, 7_200);
    await expect(find(session.token)).resolves.not.toBeNull();
    await expect(
      inTransaction((tx) => findSession(tx, TWO_HOUR_IDLE, session.token)),
    ).resolves.toBeNull();
  });

  it('judges expiry by database time, not the application clock', async () => {
    const session = await create(await createUser());
    jest.useFakeTimers({
      now: Date.now() + 60 * 86_400_000,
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
    await expect(find(session.token)).resolves.not.toBeNull();
  });
});

describe('touchSession', () => {
  /** Touches in one transaction and returns whether it wrote, and that transaction's now(). */
  async function touch(id: string): Promise<{ written: boolean; now: Date }> {
    return inTransaction(async (tx) => {
      const written = await touchSession(tx, CONFIG, id);
      const [row] = await tx.$queryRaw<{ now: Date }[]>`SELECT now() AS now`;
      return { written, now: row?.now ?? new Date(Number.NaN) };
    });
  }

  it('writes nothing within the throttle interval', async () => {
    const session = await create(await createUser());
    for (const ago of [0, 3_540]) {
      await lastSeenAgo(session.id, ago);
      const before = (await stored(session.id)).lastSeenAt;
      expect((await touch(session.id)).written).toBe(false);
      expect((await stored(session.id)).lastSeenAt).toEqual(before);
    }
  });

  it.each([3_600, 3_660])('moves lastSeenAt to now() after %i s', async (ago) => {
    const session = await create(await createUser());
    await lastSeenAgo(session.id, ago);
    const { written, now } = await touch(session.id);
    expect(written).toBe(true);
    expect((await stored(session.id)).lastSeenAt).toEqual(now);
  });

  it('keeps an idle session idle', async () => {
    const session = await create(await createUser());
    await lastSeenAgo(session.id, IDLE);
    const before = (await stored(session.id)).lastSeenAt;
    expect((await touch(session.id)).written).toBe(false);
    expect((await stored(session.id)).lastSeenAt).toEqual(before);
    await expect(find(session.token)).resolves.toBeNull();
  });

  it('takes the idle lifetime from the config it is given', async () => {
    const session = await create(await createUser());
    await lastSeenAgo(session.id, 7_200);
    await expect(inTransaction((tx) => touchSession(tx, TWO_HOUR_IDLE, session.id))).resolves.toBe(
      false,
    );
    expect((await touch(session.id)).written).toBe(true);
  });

  it('does not touch a revoked or expired session', async () => {
    const userId = await createUser();
    const revoked = await create(userId);
    const expired = await create(userId);
    await inTransaction((tx) => revokeSession(tx, revoked.id));
    await expiresIn(expired.id, -1);
    for (const { id } of [revoked, expired]) {
      await lastSeenAgo(id, 7_200);
      const before = (await stored(id)).lastSeenAt;
      expect((await touch(id)).written).toBe(false);
      expect((await stored(id)).lastSeenAt).toEqual(before);
    }
  });
});

describe('revokeSession', () => {
  it('revokes once and keeps the first revocation time', async () => {
    const session = await create(await createUser());
    await expect(inTransaction((tx) => revokeSession(tx, session.id))).resolves.toBe(true);
    const first = (await stored(session.id)).revokedAt;
    expect(first).toBeInstanceOf(Date);

    await expect(inTransaction((tx) => revokeSession(tx, session.id))).resolves.toBe(false);
    expect((await stored(session.id)).revokedAt).toEqual(first);
  });

  it('revokes only the session named', async () => {
    const userId = await createUser();
    const [revoked, kept] = [await create(userId), await create(userId)];
    await inTransaction((tx) => revokeSession(tx, revoked.id));
    await expect(find(kept.token)).resolves.toMatchObject({ sessionId: kept.id });
  });
});

describe('revokeUserSessions', () => {
  it("revokes the user's other sessions, keeps the excepted one and leaves other users alone", async () => {
    const userId = await createUser();
    const otherUserId = await createUser();
    const [first, current, third] = [
      await create(userId),
      await create(userId),
      await create(userId),
    ];
    const otherUsers = await create(otherUserId);

    const revoked = await inTransaction((tx) =>
      revokeUserSessions(tx, userId, { except: current.id }),
    );
    expect(revoked.sort()).toEqual([first.id, third.id].sort());

    await expect(find(first.token)).resolves.toBeNull();
    await expect(find(third.token)).resolves.toBeNull();
    await expect(find(current.token)).resolves.toMatchObject({ sessionId: current.id, userId });
    await expect(find(otherUsers.token)).resolves.toMatchObject({
      sessionId: otherUsers.id,
      userId: otherUserId,
    });
  });

  it('revokes every session of the user without an exception and keeps earlier revocation times', async () => {
    const userId = await createUser();
    const [earlier, first, second] = [
      await create(userId),
      await create(userId),
      await create(userId),
    ];
    await inTransaction((tx) => revokeSession(tx, earlier.id));
    const earlierRevokedAt = (await stored(earlier.id)).revokedAt;

    const revoked = await inTransaction((tx) => revokeUserSessions(tx, userId));
    expect(revoked.sort()).toEqual([first.id, second.id].sort());
    for (const { token } of [earlier, first, second]) await expect(find(token)).resolves.toBeNull();
    expect((await stored(earlier.id)).revokedAt).toEqual(earlierRevokedAt);
  });
});
