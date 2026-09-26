// Self-test of the barrier on real PostgreSQL (System Design §9.2): the
// barrier holds a transaction at a runInTransaction hook point; PostgreSQL
// itself (pg_stat_activity, pg_blocking_pids, pg_locks, NOWAIT probes) proves
// what the other transaction does meanwhile, and the committed state is
// inspected afterwards. No sleeps and no timing assumptions.
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import type { PrismaClient } from '../database/prisma-client.js';
import { runInTransaction, type Transaction } from '../database/transaction.js';
import { uuidv7 } from '../database/uuidv7.js';
import { Barrier } from './barrier.js';
import { createWorkerClient } from './integration/database.js';
import {
  backendPid,
  canLockRow,
  deferred,
  waitUntilBlocked,
} from './integration/postgres-locks.js';

const TABLE = 'harness_counters';
const TIMEOUT_MS = 30_000;

let db: PrismaClient;
let other: PrismaClient;
let observer: PrismaClient;

beforeAll(() => {
  db = createWorkerClient();
  other = createWorkerClient();
  observer = createWorkerClient();
});

afterAll(async () => {
  await Promise.all([db.$disconnect(), other.$disconnect(), observer.$disconnect()]);
});

async function seed(name: string): Promise<string> {
  const id = uuidv7();
  await db.harnessCounter.create({ data: { id, name } });
  return id;
}

/** The committed value, read from a connection outside both transactions. */
async function committedValue(id: string): Promise<number> {
  return (await observer.harnessCounter.findUniqueOrThrow({ where: { id } })).value;
}

/** Locks the row, reads its value, adds `delta`, and returns the value it read. */
async function lockAndAdd(tx: Transaction, id: string, delta: number): Promise<number> {
  await tx.lockRows('card', TABLE, [id], 'update');
  const seen = (await tx.db.harnessCounter.findUniqueOrThrow({ where: { id } })).value;
  await tx.db.harnessCounter.update({ where: { id }, data: { value: seen + delta } });
  return seen;
}

async function ungrantedLocks(pid: number): Promise<number> {
  const rows = await observer.$queryRaw<{ count: number }[]>`
    SELECT count(*)::int AS count FROM pg_locks WHERE pid = ${pid} AND NOT granted`;
  return rows[0]?.count ?? 0;
}

describe('Barrier: interleaving self-test', () => {
  it(
    'B waits on the row A holds at the barrier, then commits on top of A’s committed value',
    async () => {
      const id = await seed('interleaved');
      const barrier = new Barrier();
      const aPid = deferred<number>();
      const bPid = deferred<number>();
      const pending: Promise<unknown>[] = [];
      try {
        // A locks the row, adds 1 and stops before COMMIT.
        const txA = barrier.track(
          runInTransaction(
            db,
            async (tx) => {
              aPid.resolve(await backendPid(tx.db));
              return lockAndAdd(tx, id, 1);
            },
            { hooks: barrier.hooks({ beforeCommit: 'A:before-commit' }) },
          ),
        );
        pending.push(txA);
        await barrier.reached('A:before-commit');
        expect(await committedValue(id)).toBe(0);

        // B asks for the same row.
        const txB = runInTransaction(other, async (tx) => {
          bPid.resolve(await backendPid(tx.db));
          return lockAndAdd(tx, id, 10);
        });
        pending.push(txB);

        // PostgreSQL reports B waiting on a lock held by A.
        const a = await aPid.promise;
        const b = await bPid.promise;
        await waitUntilBlocked(observer, b, a);
        expect(await ungrantedLocks(b)).toBeGreaterThan(0);
        expect(await committedValue(id)).toBe(0);

        barrier.release('A:before-commit');
        expect(await txA).toBe(0);
        // B read A's committed value after its lock was granted (READ COMMITTED).
        expect(await txB).toBe(1);
        expect(await committedValue(id)).toBe(11);
        expect(await ungrantedLocks(b)).toBe(0);
      } finally {
        barrier.releaseAll();
        await Promise.allSettled(pending);
      }
    },
    TIMEOUT_MS,
  );

  it(
    'holds a transaction at afterLock with the row locked and nothing committed',
    async () => {
      const id = await seed('paused');
      const barrier = new Barrier();
      let txA: Promise<number> | undefined;
      try {
        txA = barrier.track(
          runInTransaction(db, (tx) => lockAndAdd(tx, id, 1), {
            hooks: barrier.hooks({
              afterLock: (_tx, request) => (request.table === TABLE ? 'A:locked' : undefined),
              beforeCommit: 'A:before-commit',
            }),
          }),
        );
        await barrier.reached('A:locked');
        expect(await canLockRow(observer, TABLE, id, 'share')).toBe(false);
        expect(barrier.hasReached('A:before-commit')).toBe(false);
        expect(await committedValue(id)).toBe(0);

        // Released ahead of arrival: A goes through before-commit without waiting.
        barrier.release('A:before-commit');
        barrier.release('A:locked');
        expect(await txA).toBe(0);
        expect(barrier.hasReached('A:before-commit')).toBe(true);
        expect(await committedValue(id)).toBe(1);
        expect(await canLockRow(observer, TABLE, id, 'update')).toBe(true);
      } finally {
        barrier.releaseAll();
        if (txA !== undefined) await Promise.allSettled([txA]);
      }
    },
    TIMEOUT_MS,
  );

  it(
    'holds a transaction at beforeLock with the row still free, then at afterLock with it locked',
    async () => {
      const id = await seed('before-lock');
      const barrier = new Barrier();
      let txA: Promise<number> | undefined;
      try {
        txA = barrier.track(
          runInTransaction(db, (tx) => lockAndAdd(tx, id, 1), {
            hooks: barrier.hooks({ beforeLock: 'A:before-lock', afterLock: 'A:locked' }),
          }),
        );
        await barrier.reached('A:before-lock');
        // The hook runs before the FOR UPDATE statement: the row is not locked yet.
        expect(await canLockRow(observer, TABLE, id, 'update')).toBe(true);
        expect(barrier.hasReached('A:locked')).toBe(false);

        barrier.release('A:before-lock');
        await barrier.reached('A:locked');
        expect(await canLockRow(observer, TABLE, id, 'share')).toBe(false);

        barrier.release('A:locked');
        expect(await txA).toBe(0);
        expect(await committedValue(id)).toBe(1);
      } finally {
        barrier.releaseAll();
        if (txA !== undefined) await Promise.allSettled([txA]);
      }
    },
    TIMEOUT_MS,
  );

  it(
    'lets the attempt after a deadlock abort through a checkpoint already released',
    async () => {
      const victimRow = await seed('victim');
      const partnerRow = await seed('partner');
      const barrier = new Barrier();
      const errors: string[] = [];
      const arrivals: number[] = [];
      const partnerLocked = deferred<number>();
      const go = deferred();
      const pending: Promise<unknown>[] = [];
      try {
        // The partner holds partnerRow, then asks for victimRow. Its long
        // deadlock_timeout makes A, which waits last with 100 ms, the one aborted.
        const partnerTx = other.$transaction(
          async (t) => {
            await t.$executeRawUnsafe(`SET LOCAL deadlock_timeout = '10s'`);
            const pid = await backendPid(t);
            await t.$queryRaw`SELECT id FROM harness_counters WHERE id = ${partnerRow}::uuid FOR UPDATE`;
            partnerLocked.resolve(pid);
            await go.promise;
            await t.$executeRaw`UPDATE harness_counters SET value = value + 100 WHERE id = ${victimRow}::uuid`;
          },
          { timeout: 20_000 },
        );
        pending.push(partnerTx);

        const txA = barrier.track(
          runInTransaction(
            db,
            async (tx) => {
              await tx.db.$executeRawUnsafe(`SET LOCAL deadlock_timeout = '100ms'`);
              await tx.lockRows('card', TABLE, [victimRow], 'update');
              if (tx.attempt === 1) {
                const partnerPid = await partnerLocked.promise;
                go.resolve();
                await waitUntilBlocked(observer, partnerPid, await backendPid(tx.db));
              }
              // Closes the cycle on attempt 1; attempt 2 runs after the partner committed.
              await tx.db
                .$executeRaw`UPDATE harness_counters SET value = value + 10 WHERE id = ${partnerRow}::uuid`;
              return tx.attempt;
            },
            {
              hooks: barrier.hooks({
                afterLock: (tx) => {
                  arrivals.push(tx.attempt);
                  return 'A:locked';
                },
              }),
              logger: { error: (message: string) => errors.push(message) },
            },
          ),
        );
        pending.push(txA);

        await barrier.reached('A:locked');
        expect(arrivals).toEqual([1]);
        barrier.release('A:locked');

        // Attempt 2 arrives at the released checkpoint and passes without a new release.
        expect(await txA).toBe(2);
        await partnerTx;
        expect(arrivals).toEqual([1, 2]);
        expect(errors).toEqual([
          'Deadlock detected (SQLSTATE 40P01) on attempt 1 of 2; retrying the transaction',
        ]);
        expect(await committedValue(victimRow)).toBe(100);
        expect(await committedValue(partnerRow)).toBe(10);
      } finally {
        barrier.releaseAll();
        go.resolve();
        await Promise.allSettled(pending);
      }
    },
    TIMEOUT_MS,
  );

  it(
    'negative control: a transaction on another row is not reported as waiting',
    async () => {
      const id = await seed('held');
      const free = await seed('free');
      const barrier = new Barrier();
      const aPid = deferred<number>();
      let txA: Promise<number> | undefined;
      try {
        txA = barrier.track(
          runInTransaction(
            db,
            async (tx) => {
              aPid.resolve(await backendPid(tx.db));
              return lockAndAdd(tx, id, 1);
            },
            { hooks: barrier.hooks({ beforeCommit: 'A:before-commit' }) },
          ),
        );
        await barrier.reached('A:before-commit');
        const a = await aPid.promise;

        // B locks a different row while A is paused: PostgreSQL must not show a wait.
        const seen = await runInTransaction(other, async (tx) => {
          const b = await backendPid(tx.db);
          const value = await lockAndAdd(tx, free, 10);
          await expect(waitUntilBlocked(observer, b, a, 200)).rejects.toThrow(
            `backend ${String(b)} never waited on ${String(a)}`,
          );
          expect(await ungrantedLocks(b)).toBe(0);
          return value;
        });
        expect(seen).toBe(0);
        expect(await committedValue(free)).toBe(10);
        expect(await committedValue(id)).toBe(0);

        barrier.release('A:before-commit');
        expect(await txA).toBe(0);
      } finally {
        barrier.releaseAll();
        if (txA !== undefined) await Promise.allSettled([txA]);
      }
    },
    TIMEOUT_MS,
  );

  it(
    'fails reached() at once with the error of a tracked transaction that never gets there',
    async () => {
      const id = await seed('failing');
      const barrier = new Barrier();
      const cause = new Error('work failed before commit');
      const txA = barrier.track(
        runInTransaction(
          db,
          async (tx) => {
            await lockAndAdd(tx, id, 1);
            throw cause;
          },
          { hooks: barrier.hooks({ beforeCommit: 'A:before-commit' }) },
        ),
      );
      try {
        // Without track() this would wait for the whole timeout (longer than the test's own).
        await expect(barrier.reached('A:before-commit', 60_000)).rejects.toMatchObject({
          message: 'checkpoint "A:before-commit" was not reached: a tracked transaction failed',
          cause,
        });
        await expect(txA).rejects.toBe(cause);
        expect(await committedValue(id)).toBe(0);
      } finally {
        barrier.releaseAll();
        await Promise.allSettled([txA]);
      }
    },
    TIMEOUT_MS,
  );
});
