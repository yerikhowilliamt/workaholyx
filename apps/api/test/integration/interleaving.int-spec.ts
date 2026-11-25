// The test barrier on real PostgreSQL (harness_counters rows): a forced interleaving where B
// is proven to wait for A's row lock from pg_stat_activity and pg_locks, never from timing,
// plus the barrier's own rules. Set INTERLEAVING_EVIDENCE_FILE to a path to record what
// PostgreSQL reported.
import { appendFileSync } from 'node:fs';
import type { PrismaClient } from '../../src/generated/prisma/client';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import {
  runInTransaction,
  setTransactionHooks,
  type TransactionHooks,
} from '../../src/common/database/transaction';
import {
  backendActivity,
  backendPid,
  installBarrier,
  waitUntilBlocked,
  type Barrier,
} from '../support/barrier';
import { connectTestDatabase, type TestDatabase } from './database';

jest.setTimeout(30_000);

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
});

function evidence(label: string, data: unknown): void {
  const file = process.env.INTERLEAVING_EVIDENCE_FILE;
  if (file) appendFileSync(file, `${JSON.stringify({ label, data })}\n`);
}

/** Inserts `count` harness rows and returns their IDs in ascending order. */
async function seed(count: number): Promise<string[]> {
  const ids = Array.from({ length: count }, () => uuidv7()).sort();
  await prisma.harnessCounter.createMany({
    data: ids.map((id, index) => ({ id, name: `row-${String(index)}` })),
  });
  return ids;
}

async function committedValue(id: string): Promise<number | undefined> {
  return (await prisma.harnessCounter.findUnique({ where: { id } }))?.value;
}

/** A flag that turns true once `promise` settles either way; never an unhandled rejection. */
function settledFlag(promise: Promise<unknown>): { settled: boolean } {
  const flag = { settled: false };
  const mark = (): void => {
    flag.settled = true;
  };
  void promise.then(mark, mark);
  return flag;
}

describe('barrier: interleaving self-test', () => {
  it('B waits for the row A holds until the barrier releases A, then commits on top of A', async () => {
    const [id = ''] = await seed(1);
    barrier = installBarrier();
    const aHolds = barrier.checkpoint('A holds the row', 'beforeCommit', { label: 'test.a' });
    const bLocks = barrier.checkpoint('B requests the row', 'beforeLock', { label: 'test.b' });
    const bLocked = barrier.checkpoint('B has the row', 'afterLock', { label: 'test.b' });

    const aPid = Promise.withResolvers<number>();
    const a = runInTransaction(
      prisma,
      async ({ tx, lockRows }) => {
        aPid.resolve(await backendPid(tx));
        await lockRows('entity', 'harness_counters', [id], 'UPDATE');
        await tx.harnessCounter.update({ where: { id }, data: { value: { increment: 1 } } });
      },
      { label: 'test.a' },
    );
    const aFlag = settledFlag(a);
    const aAtCommit = await aHolds.reached;

    const bPid = Promise.withResolvers<number>();
    const b = runInTransaction(
      prisma,
      async ({ tx, lockRows }) => {
        bPid.resolve(await backendPid(tx));
        await lockRows('entity', 'harness_counters', [id], 'UPDATE');
        const row = await tx.harnessCounter.findUniqueOrThrow({ where: { id } });
        await tx.harnessCounter.update({ where: { id }, data: { value: row.value + 10 } });
        return row.value;
      },
      { label: 'test.b' },
    );
    const bAtLock = await bLocks.reached;
    bLocks.release();

    // While A is held: PostgreSQL shows B waiting for A, and A still open and uncommitted.
    const holder = await aPid.promise;
    const bWait = await waitUntilBlocked(prisma, await bPid.promise);
    // A backend that is idle in a transaction leaves its client wait for a moment whenever it
    // serves an interrupt, and then reports no wait event: read until it is back, with a limit.
    let aActivity = await backendActivity(prisma, holder);
    const deadline = Date.now() + 10_000;
    while (aActivity.waitEventType !== 'Client' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      aActivity = await backendActivity(prisma, holder);
    }
    const outsideValue = await committedValue(id);
    const whileHeld = {
      aSettled: aFlag.settled,
      aReleased: aHolds.isReleased,
      bHasLock: bLocked.isReached,
    };
    evidence('K2 B waits while A is held', { holder, bWait, aActivity, outsideValue, whileHeld });

    expect(aAtCommit).toEqual({ label: 'test.a', attempt: 1 });
    expect(bAtLock).toMatchObject({ ids: [id], mode: 'UPDATE', level: 'entity' });
    expect(bWait).toMatchObject({
      waitEventType: 'Lock',
      waitEvent: 'transactionid',
      blockingPids: [holder],
      ungrantedLocks: ['transactionid:ShareLock'],
    });
    expect(aActivity).toMatchObject({ state: 'idle in transaction', waitEventType: 'Client' });
    expect(outsideValue).toBe(0);
    expect(whileHeld).toEqual({ aSettled: false, aReleased: false, bHasLock: false });

    // Release A: it commits, and only then does B get the row.
    aHolds.release();
    await a;
    const bGotLock = await bLocked.reached;
    const afterA = await committedValue(id);
    bLocked.release();
    const seenByB = await b;
    const finalValue = await committedValue(id);
    evidence('K3 after release', { lockedIds: bGotLock.lockedIds, afterA, seenByB, finalValue });

    expect(bGotLock.lockedIds).toEqual([id]);
    expect(afterA).toBe(1);
    expect(seenByB).toBe(1);
    expect(finalValue).toBe(11);
  });
});

describe('barrier: matching', () => {
  it('pauses only the transaction and the event its checkpoint matches', async () => {
    const [id = ''] = await seed(1);
    barrier = installBarrier();
    const cardLock = barrier.checkpoint('card lock', 'beforeLock', {
      label: 'test.held',
      level: 'card',
    });
    const held = barrier.checkpoint('held', 'beforeCommit', { label: 'test.held' });
    const work = (): Promise<string[]> =>
      runInTransaction(prisma, ({ lockRows }) =>
        lockRows('entity', 'harness_counters', [id], 'UPDATE'),
      );

    // Another label passes every hook point at once while the checkpoints are armed.
    expect(await work()).toEqual([id]);
    expect({ cardLock: cardLock.isReached, held: held.isReached }).toEqual({
      cardLock: false,
      held: false,
    });

    // The matching label passes the entity-level lock (the checkpoint wants card) and is
    // held before COMMIT.
    const matched = runInTransaction(
      prisma,
      ({ lockRows }) => lockRows('entity', 'harness_counters', [id], 'UPDATE'),
      { label: 'test.held' },
    );
    expect(await held.reached).toEqual({ label: 'test.held', attempt: 1 });
    expect(cardLock.isReached).toBe(false);
    held.release();
    expect(await matched).toEqual([id]);
  });

  it('catches successive events in creation order and passes one released in advance', async () => {
    const ids = await seed(2);
    barrier = installBarrier();
    const first = barrier.checkpoint('first lock', 'afterLock', { label: 'test.twice' });
    const second = barrier.checkpoint('second lock', 'afterLock', { label: 'test.twice' });
    const commit = barrier.checkpoint('commit', 'beforeCommit', { label: 'test.twice' });
    commit.release();

    const tx = runInTransaction(
      prisma,
      async ({ lockRows }) => [
        await lockRows('entity', 'harness_counters', [ids[0] ?? ''], 'UPDATE'),
        await lockRows('entity', 'harness_counters', [ids[1] ?? ''], 'UPDATE'),
      ],
      { label: 'test.twice' },
    );
    const firstEvent = await first.reached;
    expect(second.isReached).toBe(false);
    first.release();
    const secondEvent = await second.reached;
    second.release();

    expect(await tx).toEqual([[ids[0]], [ids[1]]]);
    expect([firstEvent.lockedIds, secondEvent.lockedIds]).toEqual([[ids[0]], [ids[1]]]);
    expect(commit.isReached).toBe(true);
  });
});

describe('barrier: installation', () => {
  it('restore() releases a held transaction and puts the previous hooks back', async () => {
    const [id = ''] = await seed(1);
    const sentinelEvents: string[] = [];
    const sentinel: TransactionHooks = {
      beforeLock: (event) => {
        sentinelEvents.push(`beforeLock ${event.label}`);
      },
      afterLock: (event) => {
        sentinelEvents.push(`afterLock ${event.label}`);
      },
      beforeCommit: (event) => {
        sentinelEvents.push(`beforeCommit ${event.label}`);
      },
    };
    const restoreSentinel = setTransactionHooks(sentinel);
    const write = (value: number): Promise<void> =>
      runInTransaction(
        prisma,
        async ({ tx, lockRows }) => {
          await lockRows('entity', 'harness_counters', [id], 'UPDATE');
          await tx.harnessCounter.update({ where: { id }, data: { value } });
        },
        { label: 'test.restore' },
      );
    try {
      const installed = installBarrier();
      barrier = installed;
      const held = installed.checkpoint('held', 'beforeCommit', { label: 'test.restore' });
      const first = write(5);
      await held.reached;
      expect(sentinelEvents).toEqual([]); // the barrier replaced the sentinel

      installed.restore();
      await first;
      expect(held.isReleased).toBe(true);
      expect(await committedValue(id)).toBe(5);

      await write(6);
      expect(sentinelEvents).toEqual([
        'beforeLock test.restore',
        'afterLock test.restore',
        'beforeCommit test.restore',
      ]);
      expect(await committedValue(id)).toBe(6);

      installed.restore(); // a second call changes nothing
      await write(7);
      expect(sentinelEvents).toHaveLength(6);
    } finally {
      restoreSentinel();
    }
  });

  it('allows one barrier at a time and rejects invalid checkpoints', () => {
    const installed = installBarrier();
    barrier = installed;
    expect(() => installBarrier()).toThrow('A barrier is already installed');
    installed.checkpoint('one', 'beforeCommit', { label: 'test.x' });
    expect(() => installed.checkpoint('one', 'afterLock', { label: 'test.x' })).toThrow(
      'already exists',
    );
    expect(() =>
      installed.checkpoint('two', 'beforeCommit', { label: 'test.x', table: 'harness_counters' }),
    ).toThrow('no level or table');

    installed.restore();
    expect(() => installed.checkpoint('three', 'beforeLock', { label: 'test.x' })).toThrow(
      'after the barrier was restored',
    );
    const next = installBarrier();
    barrier = next;
    next.restore();
  });
});
