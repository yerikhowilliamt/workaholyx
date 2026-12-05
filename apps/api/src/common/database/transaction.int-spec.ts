// The transaction helper on real PostgreSQL (harness_counters rows). Waiting is proven from
// pg_stat_activity and pg_locks, and which rows are locked from a SKIP LOCKED probe, never
// from timing. Set TRANSACTION_EVIDENCE_FILE to a path to record what PostgreSQL reported.
import { appendFileSync } from 'node:fs';
import { Logger } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from '../../generated/prisma/client';
import {
  connectTestDatabase,
  workerKey,
  type TestDatabase,
} from '../../../test/integration/database';
import { quoteName } from '../../../test/integration/global-setup';
import { uuidv7 } from '../ids/uuidv7';
import { API_SERVICE, ApiLogger, createJsonLogger, WORKER_SERVICE } from '../logging/logger.module';
import { LockOrderError } from './lock-order';
import {
  MAX_TRANSACTION_ATTEMPTS,
  runInTransaction,
  setTransactionHooks,
  type TransactionContext,
} from './transaction';

jest.setTimeout(30_000);

let db: TestDatabase;
let prisma: PrismaClient;
let lines: string[] = [];

/** Gives Nest the logger the API or the worker uses, so a test reads the line it would write. */
function captureLogs(service: string): void {
  Logger.overrideLogger(
    new ApiLogger(createJsonLogger({ write: (line: string) => lines.push(line) }, service)),
  );
}

beforeAll(async () => {
  db = await connectTestDatabase();
  prisma = db.prisma;
  captureLogs(API_SERVICE);
});

afterAll(async () => {
  await db.disconnect();
});

beforeEach(async () => {
  await db.reset();
  lines = [];
});

/** Every log line written in this test, parsed, without the fields that change per run. */
function logged(): Record<string, unknown>[] {
  return lines.map((line) => {
    const { time, pid, ...fields } = JSON.parse(line) as Record<string, unknown>;
    expect([typeof time, typeof pid]).toEqual(['string', 'number']);
    return fields;
  });
}

const ERROR_LEVEL = 50;

/** The line of a deadlock: an error with its own event, label, SQLSTATE and attempt (ADR-0002). */
const deadlockLine = (label: string, attempt: number, next: string) => ({
  level: ERROR_LEVEL,
  service: 'workaholyx-api',
  event: 'transaction.deadlock',
  msg: 'Deadlock in a transaction: a lock order bug',
  label,
  sqlstate: '40P01',
  attempt,
  maxAttempts: MAX_TRANSACTION_ATTEMPTS,
  next,
});

function evidence(label: string, data: unknown): void {
  const file = process.env.TRANSACTION_EVIDENCE_FILE;
  if (file) appendFileSync(file, `${JSON.stringify({ label, data })}\n`);
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T = undefined>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Inserts `count` harness rows and returns their IDs in ascending order. */
async function seed(count: number): Promise<string[]> {
  const ids = Array.from({ length: count }, () => uuidv7()).sort();
  await prisma.harnessCounter.createMany({
    data: ids.map((id, index) => ({ id, name: `row-${String(index)}` })),
  });
  return ids;
}

async function backendPid(tx: Prisma.TransactionClient): Promise<number> {
  const rows = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  const pid = rows[0]?.pid;
  if (pid === undefined) throw new Error('no backend pid');
  return pid;
}

interface LockWait {
  waitEventType: string | null;
  waitEvent: string | null;
  blockingPids: number[];
  ungrantedLocks: string[];
}

/** Polls PostgreSQL until the backend waits on a lock; the database, not timing, is the proof. */
async function waitForLockWait(pid: number): Promise<LockWait> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const [row] = await prisma.$queryRaw<LockWait[]>`
      SELECT a.wait_event_type AS "waitEventType", a.wait_event AS "waitEvent",
             pg_blocking_pids(a.pid) AS "blockingPids",
             ARRAY(SELECT l.locktype || ':' || l.mode FROM pg_locks l
                    WHERE l.pid = a.pid AND NOT l.granted ORDER BY 1) AS "ungrantedLocks"
        FROM pg_stat_activity a
       WHERE a.pid = ${pid}`;
    if (row?.waitEventType === 'Lock') return row;
    if (Date.now() > deadline) throw new Error(`backend ${String(pid)} never waited on a lock`);
    await new Promise((resolve) => setTimeout(resolve, 10)); // poll interval only, not evidence
  }
}

/**
 * The given rows that no other transaction has locked in a mode conflicting with `mode`,
 * found by a probe transaction that skips locked rows and then rolls back.
 */
async function unlockedRows(ids: readonly string[], mode: 'UPDATE' | 'SHARE'): Promise<string[]> {
  const probeDone = new Error('probe rollback');
  let free: string[] = [];
  await prisma
    .$transaction(async (tx) => {
      const rows =
        mode === 'UPDATE'
          ? await tx.$queryRaw<{ id: string }[]>`
              SELECT id FROM harness_counters WHERE id = ANY(${ids}::uuid[])
               ORDER BY id FOR UPDATE SKIP LOCKED`
          : await tx.$queryRaw<{ id: string }[]>`
              SELECT id FROM harness_counters WHERE id = ANY(${ids}::uuid[])
               ORDER BY id FOR SHARE SKIP LOCKED`;
      free = rows.map((row) => row.id);
      throw probeDone; // release the probe's own locks at once
    })
    .catch((error: unknown) => {
      if (error !== probeDone) throw error;
    });
  return free;
}

async function values(ids: readonly string[]): Promise<number[]> {
  const rows = await prisma.harnessCounter.findMany({ where: { id: { in: [...ids] } } });
  return ids.map((id) => rows.find((row) => row.id === id)?.value ?? Number.NaN);
}

async function lockOne(tx: Prisma.TransactionClient, id: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM harness_counters WHERE id = ${id}::uuid FOR UPDATE`;
}

describe('runInTransaction: isolation level', () => {
  it('runs at READ COMMITTED even when the database default is SERIALIZABLE', async () => {
    // A separate clone, so changing its default cannot affect the other tests.
    const iso = await connectTestDatabase(`${workerKey()}_iso`);
    await iso.prisma.$executeRawUnsafe(
      `ALTER DATABASE ${quoteName(iso.name)} SET default_transaction_isolation = 'serializable'`,
    );
    await iso.disconnect();

    const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: iso.url }) });
    const isolation = async (tx: Prisma.TransactionClient): Promise<string | undefined> =>
      (
        await tx.$queryRaw<{ level: string }[]>`
          SELECT current_setting('transaction_isolation') AS level`
      )[0]?.level;
    try {
      const plain = await client.$transaction((tx) => isolation(tx));
      const helper = await runInTransaction(client, ({ tx }) => isolation(tx));
      evidence('K1 isolation', { plainPrismaTransaction: plain, runInTransaction: helper });
      expect({ plain, helper }).toEqual({ plain: 'serializable', helper: 'read committed' });
    } finally {
      await client.$disconnect();
    }
  });
});

describe('lockRows: sorted order and mode', () => {
  it.each([0, 1, 2, 3, 4])(
    'with row %i of 5 held elsewhere, exactly the rows below it are locked while it waits',
    async (blocked) => {
      const ids = await seed(5);
      const blockerPid = deferred<number>();
      const releaseBlocker = deferred();
      const blocker = prisma.$transaction(
        async (tx) => {
          await lockOne(tx, ids[blocked] ?? '');
          blockerPid.resolve(await backendPid(tx));
          await releaseBlocker.promise;
        },
        { timeout: 20_000 },
      );
      const holder = await blockerPid.promise;

      const helperPid = deferred<number>();
      const reversed = [...ids].reverse();
      const helper = runInTransaction(
        prisma,
        async ({ tx, lockRows }) => {
          helperPid.resolve(await backendPid(tx));
          return lockRows('entity', 'harness_counters', reversed, 'UPDATE');
        },
        { label: 'test.sorted' },
      );

      const wait = await waitForLockWait(await helperPid.promise);
      const free = await unlockedRows(ids, 'UPDATE');
      releaseBlocker.resolve(undefined);
      await blocker;
      const locked = await helper;

      evidence(`K2 blocked row ${String(blocked)}`, { wait, holder, free, ids });
      expect(wait.blockingPids).toEqual([holder]);
      expect(wait.ungrantedLocks.length).toBeGreaterThan(0);
      // Rows 0..blocked-1 are locked by the helper and row `blocked` by the blocker; the rows
      // after it are still free, so the helper locks in ascending order, not input order.
      expect(free).toEqual(ids.slice(blocked + 1));
      expect(locked).toEqual(ids);
    },
  );

  it('locks FOR SHARE: other readers may share the rows, writers may not', async () => {
    const ids = await seed(3);
    const locked = deferred();
    const release = deferred();
    const helper = runInTransaction(prisma, async ({ lockRows }) => {
      await lockRows('card', 'harness_counters', ids, 'SHARE');
      locked.resolve(undefined);
      await release.promise;
    });
    await locked.promise;
    const shareFree = await unlockedRows(ids, 'SHARE');
    const updateFree = await unlockedRows(ids, 'UPDATE');
    release.resolve(undefined);
    await helper;

    evidence('K2 FOR SHARE', { shareFree, updateFree });
    expect(shareFree).toEqual(ids);
    expect(updateFree).toEqual([]);
  });

  it('locks FOR UPDATE: no other transaction may share the rows', async () => {
    const ids = await seed(3);
    const locked = deferred();
    const release = deferred();
    const helper = runInTransaction(prisma, async ({ lockRows }) => {
      await lockRows('card', 'harness_counters', ids, 'UPDATE');
      locked.resolve(undefined);
      await release.promise;
    });
    await locked.promise;
    const shareFree = await unlockedRows(ids, 'SHARE');
    release.resolve(undefined);
    await helper;

    evidence('K2 FOR UPDATE', { shareFree });
    expect(shareFree).toEqual([]);
  });

  it('returns only the rows that exist', async () => {
    const ids = await seed(2);
    const missing = uuidv7();
    const locked = await runInTransaction(prisma, ({ lockRows }) =>
      lockRows('entity', 'harness_counters', [missing, ...ids], 'UPDATE'),
    );
    expect(locked).toEqual(ids);
  });

  it('rejects an upward request before any SQL and rolls the transaction back', async () => {
    const [id = ''] = await seed(1);
    const lockEvents: string[] = [];
    const restore = setTransactionHooks({
      beforeLock: (event) => {
        lockEvents.push(event.level);
      },
    });
    try {
      await expect(
        runInTransaction(prisma, async ({ tx, lockRows }) => {
          await lockRows('card', 'harness_counters', [id], 'UPDATE');
          await tx.harnessCounter.update({ where: { id }, data: { value: 1 } });
          await lockRows('board', 'harness_counters', [id], 'UPDATE');
        }),
      ).rejects.toThrow(LockOrderError);
    } finally {
      restore();
    }
    expect(lockEvents).toEqual(['card']);
    expect(await values([id])).toEqual([0]);
  });
});

describe('runInTransaction: deadlock retry', () => {
  /**
   * Inside the victim's attempt: lock `a` through lockRows, then start a peer that locks `b`
   * and requests `a`. Once PostgreSQL shows the peer waiting for the victim, the victim
   * requests `b`, which closes the cycle. PostgreSQL runs one deadlock check per wait, after
   * deadlock_timeout (1 s by default), in the waiting session, and aborts that session. The
   * peer's check is set to a minute, so only the victim's check, which starts after the cycle
   * exists, can fire: the victim is always the one aborted with 40P01. (SET deadlock_timeout
   * needs a superuser, which the Compose role is.)
   */
  async function deadlockVictim(
    { tx, lockRows }: TransactionContext,
    [a, b]: readonly [string, string],
    peers: Promise<unknown>[],
    waits: { victimPid: number; peer: LockWait }[],
  ): Promise<void> {
    await lockRows('entity', 'harness_counters', [a], 'UPDATE');
    await tx.harnessCounter.update({ where: { id: a }, data: { value: { increment: 100 } } });
    const victimPid = await backendPid(tx);
    const peerPid = deferred<number>();
    peers.push(
      prisma.$transaction(
        async (peer) => {
          await peer.$executeRaw`SET LOCAL deadlock_timeout = '60s'`;
          await lockOne(peer, b);
          peerPid.resolve(await backendPid(peer));
          await lockOne(peer, a); // waits for the victim
          await peer.harnessCounter.updateMany({
            where: { id: { in: [a, b] } },
            data: { value: { increment: 10 } },
          });
        },
        { timeout: 20_000 },
      ),
    );
    waits.push({ victimPid, peer: await waitForLockWait(await peerPid.promise) });
    // Deliberately outside lockRows and against the order: this is the bug a deadlock reveals.
    await lockOne(tx, b);
  }

  it('retries a deadlocked attempt once, logs it as an error and drops its callbacks', async () => {
    const [a = '', b = ''] = await seed(2);
    const peers: Promise<unknown>[] = [];
    const waits: { victimPid: number; peer: LockWait }[] = [];
    const ran: number[] = [];
    let attempts = 0;

    const result = await runInTransaction(
      prisma,
      async (context) => {
        attempts += 1;
        const attempt = attempts;
        context.afterCommit(() => {
          ran.push(attempt);
        });
        if (attempt === 1) await deadlockVictim(context, [a, b], peers, waits);
        await context.lockRows('entity', 'harness_counters', [b, a], 'UPDATE');
        await context.tx.harnessCounter.updateMany({
          where: { id: { in: [a, b] } },
          data: { value: { increment: 1 } },
        });
        return `done in attempt ${String(attempt)}`;
      },
      { label: 'test.deadlock-once' },
    );
    await Promise.all(peers);

    evidence('K3 deadlock once', {
      waits,
      attempts,
      logged: logged(),
      ran,
      values: await values([a, b]),
    });
    expect(result).toBe('done in attempt 2');
    expect(attempts).toBe(2);
    expect(waits).toHaveLength(1);
    // The peer was waiting for the victim when the victim closed the cycle.
    expect(waits.map((wait) => wait.peer.blockingPids)).toEqual(
      waits.map((wait) => [wait.victimPid]),
    );
    expect(logged()).toEqual([deadlockLine('test.deadlock-once', 1, 'retrying')]);
    // Only the committed attempt's callback ran.
    expect(ran).toEqual([2]);
    // Peer +10 on both; attempt 1's +100 on `a` was rolled back; attempt 2 added +1.
    expect(await values([a, b])).toEqual([11, 11]);
  });

  it('gives up after the bound when every attempt deadlocks', async () => {
    const [a = '', b = ''] = await seed(2);
    const peers: Promise<unknown>[] = [];
    const waits: { victimPid: number; peer: LockWait }[] = [];
    const ran: number[] = [];
    let attempts = 0;

    const outcome = runInTransaction(
      prisma,
      async (context) => {
        attempts += 1;
        const attempt = attempts;
        context.afterCommit(() => {
          ran.push(attempt);
        });
        await deadlockVictim(context, [a, b], peers, waits);
      },
      { label: 'test.deadlock-always' },
    );
    const failure: unknown = await outcome.then(
      () => undefined,
      (error: unknown) => error,
    );
    await Promise.all(peers);

    evidence('K3 deadlock bound', {
      attempts,
      logged: logged(),
      ran,
      error:
        failure instanceof Error
          ? { name: failure.name, code: (failure as { code?: unknown }).code }
          : failure,
      values: await values([a, b]),
    });
    expect(failure).toBeInstanceOf(Error);
    expect(attempts).toBe(MAX_TRANSACTION_ATTEMPTS);
    expect(waits).toHaveLength(MAX_TRANSACTION_ATTEMPTS);
    expect(waits.map((wait) => wait.peer.blockingPids)).toEqual(
      waits.map((wait) => [wait.victimPid]),
    );
    expect(logged()).toEqual([
      deadlockLine('test.deadlock-always', 1, 'retrying'),
      deadlockLine('test.deadlock-always', 2, 'giving up'),
    ]);
    expect(ran).toEqual([]);
    // Both peers committed (+10 each); neither victim attempt did.
    expect(await values([a, b])).toEqual([20, 20]);
  });

  it('writes both events through the worker logger as well', async () => {
    captureLogs(WORKER_SERVICE);
    try {
      const [a = '', b = ''] = await seed(2);
      const peers: Promise<unknown>[] = [];
      const waits: { victimPid: number; peer: LockWait }[] = [];
      let attempts = 0;
      await runInTransaction(
        prisma,
        async (context) => {
          attempts += 1;
          if (attempts === 1) await deadlockVictim(context, [a, b], peers, waits);
          context.afterCommit(() => {
            throw new TypeError('publish failed');
          });
        },
        { label: 'test.worker-events' },
      );
      await Promise.all(peers);
      expect(logged()).toEqual([
        { ...deadlockLine('test.worker-events', 1, 'retrying'), service: WORKER_SERVICE },
        {
          level: ERROR_LEVEL,
          service: WORKER_SERVICE,
          event: 'transaction.after_commit_failed',
          msg: 'After-commit callback failed',
          label: 'test.worker-events',
          errorType: 'TypeError',
        },
      ]);
    } finally {
      captureLogs(API_SERVICE);
    }
  });
});

describe('runInTransaction: post-commit callbacks', () => {
  it('does not run callbacks when the work throws, and rolls back', async () => {
    const ran: string[] = [];
    await expect(
      runInTransaction(prisma, async ({ tx, afterCommit }) => {
        afterCommit(() => {
          ran.push('callback');
        });
        await tx.harnessCounter.create({ data: { id: uuidv7(), name: 'rolled-back' } });
        throw new Error('work failed');
      }),
    ).rejects.toThrow('work failed');

    expect(ran).toEqual([]);
    expect(await prisma.harnessCounter.count()).toBe(0);
  });

  it('does not run callbacks when COMMIT fails', async () => {
    const [id = ''] = await seed(1);
    const ran: string[] = [];
    const restore = setTransactionHooks({
      beforeCommit: () => {
        ran.push('beforeCommit');
      },
    });
    // A deferred unique constraint is checked at COMMIT, after the work and beforeCommit.
    let failure: unknown;
    try {
      await runInTransaction(prisma, async ({ tx, afterCommit }) => {
        afterCommit(() => {
          ran.push('callback');
        });
        await tx.$executeRaw`
          CREATE TEMPORARY TABLE commit_check (
            id uuid UNIQUE DEFERRABLE INITIALLY DEFERRED) ON COMMIT DROP`;
        await tx.$executeRaw`INSERT INTO commit_check VALUES (${id}::uuid), (${id}::uuid)`;
        ran.push('work done');
      });
    } catch (error: unknown) {
      failure = error;
    } finally {
      restore();
    }

    evidence('K4 commit failure', String(failure).split('\n').pop());
    // Raised by COMMIT itself, so Prisma passes the adapter's error through unwrapped.
    expect(String(failure)).toMatch(/UniqueConstraintViolation/);
    expect(ran).toEqual(['work done', 'beforeCommit']);
  });

  it('runs callbacks in order after COMMIT, when other connections see the data', async () => {
    const id = uuidv7();
    const seen: string[] = [];
    const visible = async (): Promise<boolean> =>
      (await prisma.harnessCounter.count({ where: { id } })) === 1;
    const restore = setTransactionHooks({
      beforeCommit: async () => {
        seen.push(`beforeCommit visible=${String(await visible())}`);
      },
    });
    try {
      await runInTransaction(prisma, async ({ tx, afterCommit }) => {
        afterCommit(async () => {
          seen.push(`first visible=${String(await visible())}`);
        });
        afterCommit(() => {
          seen.push('second');
        });
        await tx.harnessCounter.create({ data: { id, name: 'committed' } });
      });
    } finally {
      restore();
    }

    evidence('K4 callbacks', seen);
    expect(seen).toEqual(['beforeCommit visible=false', 'first visible=true', 'second']);
  });

  it('logs a failing callback as an error and still runs the next one', async () => {
    const ran: string[] = [];
    const result = await runInTransaction(
      prisma,
      ({ afterCommit }) => {
        afterCommit(() => {
          throw new TypeError('publish failed');
        });
        afterCommit(() => {
          ran.push('second');
        });
        return Promise.resolve('committed');
      },
      { label: 'test.callback-failure' },
    );

    expect(result).toBe('committed');
    expect(ran).toEqual(['second']);
    // The class of the error, never its text.
    expect(logged()).toEqual([
      {
        level: ERROR_LEVEL,
        service: 'workaholyx-api',
        event: 'transaction.after_commit_failed',
        msg: 'After-commit callback failed',
        label: 'test.callback-failure',
        errorType: 'TypeError',
      },
    ]);
    expect(lines.join('\n')).not.toContain('publish failed');
  });

  it('rejects lockRows and afterCommit once the transaction has ended', async () => {
    let context: TransactionContext | undefined;
    await runInTransaction(prisma, (ctx) => {
      context = ctx;
      return Promise.resolve();
    });
    expect(() => context?.afterCommit(() => undefined)).toThrow(/after transaction/);
    await expect(
      context?.lockRows('entity', 'harness_counters', [uuidv7()], 'UPDATE'),
    ).rejects.toThrow(/after transaction/);
  });
});

describe('runInTransaction: hook points', () => {
  it('calls beforeLock, afterLock and beforeCommit in order, and awaits each one', async () => {
    const ids = await seed(3);
    const [first = '', second = '', third = ''] = ids;
    const events: string[] = [];
    const pausedAfterLock = deferred();
    const resumeAfterLock = deferred();
    const restore = setTransactionHooks({
      beforeLock: (event) => {
        events.push(
          `beforeLock ${event.label}#${String(event.attempt)} ${event.level} ${event.mode} [${event.ids.join(',')}]`,
        );
      },
      afterLock: async (event) => {
        events.push(`afterLock ${event.level} [${event.lockedIds.join(',')}]`);
        if (event.level === 'board') {
          pausedAfterLock.resolve(undefined);
          await resumeAfterLock.promise;
        }
      },
      beforeCommit: (event) => {
        events.push(`beforeCommit ${event.label}#${String(event.attempt)}`);
      },
    });

    try {
      const run = runInTransaction(
        prisma,
        async ({ lockRows, afterCommit }) => {
          await lockRows('board', 'harness_counters', [second, first], 'UPDATE');
          events.push('work after board lock');
          await lockRows('entity', 'harness_counters', [third], 'SHARE');
          afterCommit(() => {
            events.push('afterCommit');
          });
        },
        { label: 'test.hooks' },
      );

      // Held in afterLock: PostgreSQL shows the board rows locked, the work has not moved on.
      await pausedAfterLock.promise;
      const freeWhilePaused = await unlockedRows(ids, 'UPDATE');
      const eventsWhilePaused = [...events];
      resumeAfterLock.resolve(undefined);
      await run;

      evidence('hooks', { freeWhilePaused, events });
      expect(freeWhilePaused).toEqual([third]);
      expect(eventsWhilePaused).toEqual([
        `beforeLock test.hooks#1 board UPDATE [${first},${second}]`,
        `afterLock board [${first},${second}]`,
      ]);
    } finally {
      restore();
    }

    expect(events).toEqual([
      `beforeLock test.hooks#1 board UPDATE [${first},${second}]`,
      `afterLock board [${first},${second}]`,
      'work after board lock',
      `beforeLock test.hooks#1 entity SHARE [${third}]`,
      `afterLock entity [${third}]`,
      'beforeCommit test.hooks#1',
      'afterCommit',
    ]);
  });

  it('calls no hook once they are restored (inert by default)', async () => {
    const ids = await seed(1);
    const events: string[] = [];
    const restore = setTransactionHooks({
      beforeLock: () => {
        events.push('beforeLock');
      },
    });
    restore();
    await runInTransaction(prisma, ({ lockRows }) =>
      lockRows('entity', 'harness_counters', ids, 'UPDATE'),
    );
    expect(events).toEqual([]);
  });
});
