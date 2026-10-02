// claimJobs on real PostgreSQL (B1.2, System Design §4.8.3 "Jobs"). The
// interleaving is forced with the B0.8 barrier: worker A's claim transaction is
// held open before COMMIT while worker B claims. PostgreSQL itself (pg_locks,
// pg_stat_activity, NOWAIT probes) shows what B does meanwhile; the committed
// rows are inspected afterwards. No sleeps.
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';

import type { PrismaClient } from '../database/prisma-client.js';
import {
  runInTransaction,
  type Transaction,
  type TransactionHooks,
} from '../database/transaction.js';
import { Barrier } from '../testing/barrier.js';
import { createWorkerClient } from '../testing/integration/database.js';
import { enqueueTestJob, expectOnlyIdentifierPayloads } from '../testing/integration/jobs.js';
import {
  backendPid,
  canLockRow,
  deferred,
  waitUntilBlocked,
  type Deferred,
} from '../testing/integration/postgres-locks.js';
import { claimJobs } from './claim-jobs.js';

const TIMEOUT_MS = 30_000;
const LEASE_MS = 60_000;

let db: PrismaClient;
let other: PrismaClient;
let observer: PrismaClient;

beforeAll(() => {
  db = createWorkerClient();
  other = createWorkerClient();
  observer = createWorkerClient();
});

afterEach(async () => {
  await expectOnlyIdentifierPayloads(db);
});

afterAll(async () => {
  await Promise.all([db.$disconnect(), other.$disconnect(), observer.$disconnect()]);
});

/** The barrier's beforeCommit hook, after recording the transaction's backend PID. */
function withPid(hooks: TransactionHooks, pid: Deferred<number>): TransactionHooks {
  return {
    beforeCommit: async (tx: Transaction) => {
      pid.resolve(await backendPid(tx.db));
      await hooks.beforeCommit?.(tx);
    },
  };
}

async function seed(count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) ids.push(await enqueueTestJob(db));
  return ids.sort();
}

async function ungrantedLocks(pid: number): Promise<number> {
  const rows = await observer.$queryRaw<{ count: bigint }[]>`
    SELECT count(*) AS count FROM pg_locks WHERE pid = ${pid} AND NOT granted`;
  return Number(rows[0]?.count ?? -1);
}

async function waitEventType(pid: number): Promise<string | null> {
  const rows = await observer.$queryRaw<{ wait_event_type: string | null }[]>`
    SELECT wait_event_type FROM pg_stat_activity WHERE pid = ${pid}`;
  return rows[0]?.wait_event_type ?? null;
}

describe('claimJobs', () => {
  it(
    'gives a concurrent worker only the rows the other did not lock, without waiting',
    async () => {
      const all = await seed(6);
      const barrier = new Barrier();
      const pidA = deferred<number>();
      const pidB = deferred<number>();
      try {
        const a = barrier.track(
          claimJobs(
            db,
            { limit: 3, workerId: 'worker-a', leaseMs: LEASE_MS },
            { hooks: withPid(barrier.hooks({ beforeCommit: 'A:before-commit' }), pidA) },
          ),
        );
        await barrier.reached('A:before-commit');

        const b = barrier.track(
          claimJobs(
            other,
            { limit: 10, workerId: 'worker-b', leaseMs: LEASE_MS },
            { hooks: withPid(barrier.hooks({ beforeCommit: 'B:before-commit' }), pidB) },
          ),
        );
        // B finished its claim statement while A still holds its locks.
        await barrier.reached('B:before-commit');
        const waiterPid = await pidB.promise;
        expect(await ungrantedLocks(waiterPid)).toBe(0);
        expect(await waitEventType(waiterPid)).not.toBe('Lock');
        // All six rows are locked now: three by A, three by B.
        for (const id of all) expect(await canLockRow(observer, 'jobs', id, 'update')).toBe(false);

        barrier.release('A:before-commit');
        barrier.release('B:before-commit');
        const [claimedA, claimedB] = await Promise.all([a, b]);

        const idsA = claimedA.map((j) => j.id);
        const idsB = claimedB.map((j) => j.id);
        expect(idsA).toHaveLength(3);
        expect(idsB).toHaveLength(3);
        expect(idsA.filter((id) => idsB.includes(id))).toEqual([]);
        expect([...idsA, ...idsB].sort()).toEqual(all);

        const committed = await db.$queryRaw<
          {
            id: string;
            status: string;
            lease_owner: string;
            lease_generation: bigint;
            attempts: number;
            leased: boolean;
          }[]
        >`
          SELECT id::text, status::text, lease_owner, lease_generation, attempts,
                 lease_expires_at > now() AS leased
          FROM jobs ORDER BY id`;
        for (const row of committed) {
          expect(row).toMatchObject({
            status: 'RUNNING',
            lease_generation: 1n,
            attempts: 1,
            leased: true,
          });
          expect(row.lease_owner).toBe(idsA.includes(row.id) ? 'worker-a' : 'worker-b');
        }
        for (const job of [...claimedA, ...claimedB]) {
          expect(job.leaseGeneration).toBe(1n);
          expect(job.attempts).toBe(1);
          expect(job.type).toBe('CLEAN_UPLOAD_ATTEMPT');
        }
      } finally {
        barrier.releaseAll();
      }
    },
    TIMEOUT_MS,
  );

  it(
    'negative control: the same probe sees a claim without SKIP LOCKED wait on A',
    async () => {
      await seed(2);
      const barrier = new Barrier();
      const pidA = deferred<number>();
      try {
        const a = barrier.track(
          claimJobs(
            db,
            { limit: 1, workerId: 'worker-a', leaseMs: LEASE_MS },
            { hooks: withPid(barrier.hooks({ beforeCommit: 'A:before-commit' }), pidA) },
          ),
        );
        await barrier.reached('A:before-commit');

        const pidB = deferred<number>();
        const b = runInTransaction(other, async (tx) => {
          pidB.resolve(await backendPid(tx.db));
          return tx.db.$queryRaw<{ id: string }[]>`
            SELECT id::text FROM jobs ORDER BY run_after, id FOR UPDATE`;
        });
        await waitUntilBlocked(observer, await pidB.promise, await pidA.promise);
        expect(await ungrantedLocks(await pidB.promise)).toBeGreaterThan(0);

        barrier.release('A:before-commit');
        await Promise.all([a, b]);
      } finally {
        barrier.releaseAll();
      }
    },
    TIMEOUT_MS,
  );

  it('skips jobs that are not due or not claimable', async () => {
    const due = await enqueueTestJob(db);
    await enqueueTestJob(db, { runAfter: new Date(Date.now() + 60 * 60 * 1000) });
    const retryable = await enqueueTestJob(db);
    const others = [await enqueueTestJob(db), await enqueueTestJob(db), await enqueueTestJob(db)];
    await db.$executeRaw`UPDATE jobs SET status = 'FAILED_RETRYABLE' WHERE id = ${retryable}::uuid`;
    const [succeeded, dead, running] = others;
    await db.$executeRaw`UPDATE jobs SET status = 'SUCCEEDED' WHERE id = ${succeeded}::uuid`;
    await db.$executeRaw`UPDATE jobs SET status = 'DEAD' WHERE id = ${dead}::uuid`;
    // A RUNNING job whose lease is still valid.
    await db.$executeRaw`
      UPDATE jobs SET status = 'RUNNING', lease_expires_at = now() + interval '1 hour'
      WHERE id = ${running}::uuid`;

    const claimed = await claimJobs(db, { limit: 10, workerId: 'worker-a', leaseMs: LEASE_MS });

    expect(claimed.map((j) => j.id)).toEqual([due, retryable].sort());
  });

  it('claims at most the limit, oldest run_after first', async () => {
    const hourAgo = Date.now() - 60 * 60 * 1000;
    const oldest = await enqueueTestJob(db, { runAfter: new Date(hourAgo) });
    const older = await enqueueTestJob(db, { runAfter: new Date(hourAgo + 1000) });
    await enqueueTestJob(db);

    const claimed = await claimJobs(db, { limit: 2, workerId: 'worker-a', leaseMs: LEASE_MS });

    expect(claimed.map((j) => j.id)).toEqual([oldest, older].sort());
  });
});
