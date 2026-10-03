// B1.8 sessions on real PostgreSQL through real HTTP: idle and absolute expiry
// and revocation (aged by writing timestamps, never by sleeping), the throttled
// last_seen_at, logout (idempotent, SESSION_REVOKED published only after
// commit, proven with a barrier and pg_stat_activity), a failing publisher, and
// revokeAllExcept.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';

import type { PrismaClient } from '../database/prisma-client.js';
import { runInTransaction } from '../database/transaction.js';
import { PasswordHasher } from '../identity/password-hasher.js';
import { at } from '../testing/present.js';
import { Barrier } from '../testing/barrier.js';
import {
  type AuthTestApp,
  call,
  createPasswordAccount,
  signIn,
  startAuthApp,
  type TestAccount,
} from '../testing/http/auth-test-app.js';
import { createWorkerClient } from '../testing/integration/database.js';
import { createSession, createUser } from '../testing/integration/identity-factories.js';
import {
  backendPid,
  deferred,
  ungrantedLocks,
  waitForBackendBlockedBy,
} from '../testing/integration/postgres-locks.js';
import { SessionService } from './session.service.js';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

let db: PrismaClient;
let observer: PrismaClient;
let auth: AuthTestApp;
let account: TestAccount;

beforeAll(async () => {
  db = createWorkerClient();
  observer = createWorkerClient();
  auth = await startAuthApp();
});

beforeEach(async () => {
  account = await createPasswordAccount(db, auth.app.get(PasswordHasher));
});

afterEach(() => {
  auth.capture.clear();
  auth.publisher.clear();
});

afterAll(async () => {
  await auth.close();
  await db.$disconnect();
  await observer.$disconnect();
});

function me(cookie: string) {
  return call(auth.baseUrl, 'GET', '/me', { cookie });
}

function logout(cookie: string) {
  return call(auth.baseUrl, 'POST', '/auth/logout', { cookie });
}

/** The only session row (each test signs in once unless it says otherwise). */
async function onlySession(): Promise<{ id: string; last_seen_at: Date; revoked_at: Date | null }> {
  const rows = await observer.$queryRaw<
    { id: string; last_seen_at: Date; revoked_at: Date | null }[]
  >`SELECT id::text, last_seen_at, revoked_at FROM sessions`;
  if (rows.length !== 1) throw new Error(`expected one session, found ${String(rows.length)}`);
  return at(rows);
}

/** Moves a session's timestamps by writing them (relative to the database clock). */
async function age(column: 'last_seen_at' | 'expires_at', offsetMs: number): Promise<void> {
  const offset = `${String(offsetMs)} milliseconds`;
  if (column === 'last_seen_at') {
    await db.$executeRaw`UPDATE sessions SET last_seen_at = now() + ${offset}::interval`;
  } else {
    await db.$executeRaw`UPDATE sessions SET expires_at = now() + ${offset}::interval`;
  }
}

describe('session validity', () => {
  it('rejects a session idle for 7 days and accepts one idle for just under', async () => {
    const cookie = await signIn(auth.baseUrl, account);
    await age('last_seen_at', -(7 * DAY_MS - MINUTE_MS));
    expect((await me(cookie)).status).toBe(200);

    await age('last_seen_at', -7 * DAY_MS);
    const response = await me(cookie);
    expect(response.status).toBe(401);
    expect(response.body).toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('rejects a session past its absolute expiry even when it was just used', async () => {
    const cookie = await signIn(auth.baseUrl, account);
    await age('expires_at', MINUTE_MS);
    expect((await me(cookie)).status).toBe(200);

    await age('expires_at', 0);
    expect((await onlySession()).last_seen_at.getTime()).toBeGreaterThan(Date.now() - MINUTE_MS);
    expect((await me(cookie)).status).toBe(401);
  });

  it('sets the absolute expiry 30 days after sign-in', async () => {
    await signIn(auth.baseUrl, account);
    const rows = await db.$queryRaw<{ lifetime_ms: number }[]>`
      SELECT (extract(epoch FROM expires_at - created_at) * 1000)::float8 AS lifetime_ms FROM sessions`;
    expect(rows).toEqual([{ lifetime_ms: 30 * DAY_MS }]);
  });

  it('rejects a revoked session', async () => {
    const cookie = await signIn(auth.baseUrl, account);
    await db.$executeRaw`UPDATE sessions SET revoked_at = now()`;
    expect((await me(cookie)).status).toBe(401);
  });

  it('rewrites last_seen_at only when it is older than the 5-minute throttle', async () => {
    const cookie = await signIn(auth.baseUrl, account);

    await age('last_seen_at', -4 * MINUTE_MS);
    const recent = (await onlySession()).last_seen_at;
    expect((await me(cookie)).status).toBe(200);
    expect((await onlySession()).last_seen_at).toEqual(recent);

    await age('last_seen_at', -6 * MINUTE_MS);
    const stale = (await onlySession()).last_seen_at;
    expect((await me(cookie)).status).toBe(200);
    expect((await onlySession()).last_seen_at.getTime()).toBeGreaterThan(
      stale.getTime() + 5 * MINUTE_MS,
    );
  });

  it('treats a malformed or unknown cookie as no session', async () => {
    await signIn(auth.baseUrl, account);
    for (const cookie of ['', 'short', 'A'.repeat(43), '%%%', 'A'.repeat(44)]) {
      expect((await me(cookie)).status).toBe(401);
    }
  });
});

describe('POST /auth/logout', () => {
  it('revokes the session, clears the cookie and publishes SESSION_REVOKED once; repeating it changes nothing', async () => {
    const cookie = await signIn(auth.baseUrl, account);
    const { id } = await onlySession();

    const response = await logout(cookie);
    expect(response.status).toBe(204);
    expect(response.sessionCookie).toBe('');
    expect(response.setCookie).toMatch(/Expires=Thu, 01 Jan 1970/);
    const revoked = await onlySession();
    expect(revoked.revoked_at).not.toBeNull();
    expect(auth.publisher.events).toEqual([
      {
        type: 'SESSION_REVOKED',
        userId: account.userId,
        sessionIds: [id],
        occurredAt: revoked.revoked_at,
      },
    ]);
    expect((await me(cookie)).status).toBe(401);

    // The same request again: no longer signed in, and nothing changes.
    const again = await logout(cookie);
    expect(again.status).toBe(401);
    expect(again.body).toMatchObject({ code: 'UNAUTHENTICATED' });
    expect((await onlySession()).revoked_at).toEqual(revoked.revoked_at);
    expect(auth.publisher.attempts).toBe(1);
  });

  it('requires a session: an anonymous logout is rejected', async () => {
    const response = await call(auth.baseUrl, 'POST', '/auth/logout');
    expect(response.status).toBe(401);
    expect(auth.publisher.attempts).toBe(0);
  });

  it('revokes once and publishes once, only after commit, when two logouts of one session race', async () => {
    await signIn(auth.baseUrl, account);
    const { id } = await onlySession();
    const sessions = auth.app.get(SessionService);
    const barrier = new Barrier();
    const holder = deferred<number>();
    let results: [boolean, boolean] | undefined;
    try {
      const a = barrier.track(
        sessions.revoke(id, {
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

      const b = barrier.track(sessions.revoke(id));
      const waiterPid = await waitForBackendBlockedBy(observer, holderPid);
      expect((await ungrantedLocks(observer, waiterPid)).length).toBeGreaterThan(0);
      // A registered its event, but nothing is published or committed before COMMIT.
      expect(auth.publisher.attempts).toBe(0);
      expect((await onlySession()).revoked_at).toBeNull();

      barrier.release('A:before-commit');
      results = [await a, await b];
    } finally {
      barrier.releaseAll();
    }

    expect(results).toEqual([true, false]);
    expect((await onlySession()).revoked_at).not.toBeNull();
    expect(auth.publisher.events).toHaveLength(1);
    expect(auth.publisher.events[0]).toMatchObject({ type: 'SESSION_REVOKED', sessionIds: [id] });
  });

  it('still logs out when the security-event publisher fails', async () => {
    const cookie = await signIn(auth.baseUrl, account);
    auth.publisher.failAll();

    const response = await logout(cookie);

    expect(response.status).toBe(204);
    expect((await onlySession()).revoked_at).not.toBeNull();
    expect(auth.publisher.attempts).toBe(1);
    await auth.capture.waitFor(
      (entry) =>
        entry.msg === 'Security event publish failed after commit' && entry.level === 'error',
    );
  });
});

describe('SessionService.revokeAllExcept', () => {
  it("revokes every other session of the user, leaves the kept one and other users' sessions, and publishes one event", async () => {
    const keep = await createSession(db, { userId: account.userId });
    const other1 = await createSession(db, { userId: account.userId });
    const other2 = await createSession(db, { userId: account.userId });
    const alreadyRevoked = await createSession(db, {
      userId: account.userId,
      revokedAt: new Date(),
    });
    const stranger = await createUser(db);
    const strangers = await createSession(db, { userId: stranger.id });
    const sessions = auth.app.get(SessionService);

    const revoked = await runInTransaction(db, (tx) =>
      sessions.revokeAllExcept(tx, account.userId, keep.id),
    );

    expect(revoked).toEqual([other1.id, other2.id].sort());
    const rows = await db.$queryRaw<{ id: string; revoked: boolean }[]>`
      SELECT id::text, revoked_at IS NOT NULL AS revoked FROM sessions`;
    const state = Object.fromEntries(rows.map((row) => [row.id, row.revoked]));
    expect(state).toEqual({
      [keep.id]: false,
      [other1.id]: true,
      [other2.id]: true,
      [alreadyRevoked.id]: true,
      [strangers.id]: false,
    });
    expect(auth.publisher.events).toEqual([
      expect.objectContaining({
        type: 'SESSION_REVOKED',
        userId: account.userId,
        sessionIds: [other1.id, other2.id].sort(),
      }),
    ]);
  });

  it('revokes all of them when nothing is kept, and publishes nothing when there is nothing to revoke', async () => {
    const a = await createSession(db, { userId: account.userId });
    const sessions = auth.app.get(SessionService);

    expect(
      await runInTransaction(db, (tx) => sessions.revokeAllExcept(tx, account.userId, null)),
    ).toEqual([a.id]);
    expect(
      await runInTransaction(db, (tx) => sessions.revokeAllExcept(tx, account.userId, null)),
    ).toEqual([]);
    expect(auth.publisher.events).toHaveLength(1);
  });
});
