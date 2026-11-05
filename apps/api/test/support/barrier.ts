// Test barrier: named checkpoints that pause a transaction at one of the hook points of
// runInTransaction (beforeLock, afterLock, beforeCommit) until the test releases it. With it a
// test forces an exact interleaving, and proves that the other transaction waits by reading
// PostgreSQL (waitUntilBlocked), never by sleeping or timing (System Design §9.2).
//
//   let barrier: Barrier | undefined;
//   afterEach(() => barrier?.restore());
//
//   it('B waits for A', async () => {
//     barrier = installBarrier();
//     const aHolds = barrier.checkpoint('A holds the row', 'beforeCommit', { label: 'test.a' });
//     const bLocks = barrier.checkpoint('B requests the row', 'beforeLock', { label: 'test.b' });
//
//     const [aPid, bPid] = [Promise.withResolvers<number>(), Promise.withResolvers<number>()];
//     const a = runInTransaction(prisma, async ({ tx, lockRows }) => {
//       aPid.resolve(await backendPid(tx));
//       await lockRows('entity', 'harness_counters', [id], 'UPDATE');
//       await tx.harnessCounter.update({ where: { id }, data: { value: 1 } });
//     }, { label: 'test.a' });
//     await aHolds.reached; // A has its lock and its write, and is paused before COMMIT
//
//     const b = runInTransaction(prisma, async ({ tx, lockRows }) => {
//       bPid.resolve(await backendPid(tx));
//       await lockRows('entity', 'harness_counters', [id], 'UPDATE');
//       ...
//     }, { label: 'test.b' });
//     await bLocks.reached;
//     bLocks.release(); // B sends its lock statement
//     const wait = await waitUntilBlocked(prisma, await bPid.promise);
//     expect(wait.blockingPids).toEqual([await aPid.promise]); // proof from PostgreSQL
//
//     aHolds.release(); // A commits, which lets B take the lock
//     await Promise.all([a, b]);
//     // assert the committed state with a fresh query
//   });
//
// Matching: a checkpoint catches the first event at its hook point whose label (and attempt,
// level and table, when given) match, and nothing after that; events no checkpoint catches
// pass through at once. Checkpoints with the same match catch successive events in the order
// they were created. Releasing a checkpoint before it is reached lets the event through
// without pausing.
//
// Limits: Prisma rolls back an interactive transaction after 5 s (and waits at most 2 s for a
// pool connection), so a transaction must not be held longer than that. Only one barrier can
// be installed at a time; it replaces the hooks installed before it, and restore() puts them
// back. Jest gives every test file its own module registry, so hooks never reach another file.
import type { PrismaClient, Prisma } from '../../src/generated/prisma/client';
import type { LockLevel } from '../../src/common/database/lock-order';
import {
  setTransactionHooks,
  type LockEvent,
  type LockedEvent,
  type TransactionEvent,
} from '../../src/common/database/transaction';

/** The event each hook point passes to a checkpoint. */
export interface CheckpointEvents {
  beforeLock: LockEvent;
  afterLock: LockedEvent;
  beforeCommit: TransactionEvent;
}

export type CheckpointPoint = keyof CheckpointEvents;

export interface CheckpointMatch {
  /** The label passed to runInTransaction. */
  readonly label: string;
  /** Only this attempt (2 is the retry after a deadlock); any attempt when omitted. */
  readonly attempt?: number;
  /** beforeLock and afterLock only. */
  readonly level?: LockLevel;
  /** beforeLock and afterLock only. */
  readonly table?: string;
}

export interface Checkpoint<E> {
  readonly name: string;
  readonly point: CheckpointPoint;
  /** Resolves with the hook event once a transaction is paused here. */
  readonly reached: Promise<E>;
  readonly isReached: boolean;
  readonly isReleased: boolean;
  /** Lets the paused transaction continue (or, before it arrives, lets it pass). */
  release(): void;
}

export interface Barrier {
  /** Adds a checkpoint; names must be unique within the barrier. */
  checkpoint<P extends CheckpointPoint>(
    name: string,
    point: P,
    match: CheckpointMatch,
  ): Checkpoint<CheckpointEvents[P]>;
  /**
   * Removes the barrier's hooks, restores the ones installed before it and releases every
   * checkpoint still held. Safe to call more than once.
   */
  restore(): void;
}

/** How the hooks see a checkpoint, whatever its event type (the hook point decides it). */
interface HeldPoint {
  readonly name: string;
  readonly point: CheckpointPoint;
  readonly isReached: boolean;
  release(): void;
  matches(event: TransactionEvent): boolean;
  hold(event: TransactionEvent): Promise<void>;
}

class BarrierCheckpoint<E extends TransactionEvent> implements Checkpoint<E>, HeldPoint {
  readonly reached: Promise<E>;
  private readonly arrival = Promise.withResolvers<E>();
  private readonly releaseGate = Promise.withResolvers<undefined>();
  private reachedFlag = false;
  private releasedFlag = false;

  constructor(
    readonly name: string,
    readonly point: CheckpointPoint,
    readonly match: CheckpointMatch,
  ) {
    this.reached = this.arrival.promise;
  }

  get isReached(): boolean {
    return this.reachedFlag;
  }

  get isReleased(): boolean {
    return this.releasedFlag;
  }

  release(): void {
    this.releasedFlag = true;
    this.releaseGate.resolve(undefined);
  }

  matches(event: E): boolean {
    const { label, attempt, level, table } = this.match;
    if (event.label !== label) return false;
    if (attempt !== undefined && event.attempt !== attempt) return false;
    if (level !== undefined && !('level' in event && event.level === level)) return false;
    if (table !== undefined && !('table' in event && event.table === table)) return false;
    return true;
  }

  /** Called by the hook: marks the checkpoint reached and waits for release(). */
  async hold(event: E): Promise<void> {
    this.reachedFlag = true;
    this.arrival.resolve(event);
    await this.releaseGate.promise;
  }
}

let barrierInstalled = false;

/** Installs a barrier for every transaction in this test file until restore() is called. */
export function installBarrier(): Barrier {
  if (barrierInstalled) throw new Error('A barrier is already installed; restore it first.');
  barrierInstalled = true;

  const checkpoints: HeldPoint[] = [];
  let restored = false;

  const hold = async (point: CheckpointPoint, event: TransactionEvent): Promise<void> => {
    const checkpoint = checkpoints.find(
      (candidate) => candidate.point === point && !candidate.isReached && candidate.matches(event),
    );
    if (checkpoint) await checkpoint.hold(event);
  };

  const restorePrevious = setTransactionHooks({
    beforeLock: (event) => hold('beforeLock', event),
    afterLock: (event) => hold('afterLock', event),
    beforeCommit: (event) => hold('beforeCommit', event),
  });

  return {
    checkpoint<P extends CheckpointPoint>(
      name: string,
      point: P,
      match: CheckpointMatch,
    ): Checkpoint<CheckpointEvents[P]> {
      if (restored) throw new Error(`Checkpoint "${name}" added after the barrier was restored.`);
      if (checkpoints.some((existing) => existing.name === name)) {
        throw new Error(`Checkpoint "${name}" already exists.`);
      }
      if (point === 'beforeCommit' && (match.level !== undefined || match.table !== undefined)) {
        throw new Error(`Checkpoint "${name}": beforeCommit events have no level or table.`);
      }
      const checkpoint = new BarrierCheckpoint<CheckpointEvents[P]>(name, point, match);
      checkpoints.push(checkpoint);
      return checkpoint;
    },
    restore(): void {
      if (restored) return;
      restored = true;
      restorePrevious();
      barrierInstalled = false;
      for (const checkpoint of checkpoints) checkpoint.release();
    },
  };
}

/** The PostgreSQL backend process of a transaction, as pg_stat_activity knows it. */
export async function backendPid(tx: Prisma.TransactionClient): Promise<number> {
  const [row] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  if (row === undefined) throw new Error('pg_backend_pid() returned no row.');
  return row.pid;
}

/** What PostgreSQL reports about one backend: the evidence a concurrency test asserts on. */
export interface BackendActivity {
  readonly pid: number;
  /** For example `active`, or `idle in transaction` for a transaction paused at a checkpoint. */
  readonly state: string | null;
  readonly waitEventType: string | null;
  readonly waitEvent: string | null;
  /** pg_blocking_pids: the backends holding the lock this one waits for. */
  readonly blockingPids: number[];
  /** `locktype:mode` of every lock this backend requested and was not granted. */
  readonly ungrantedLocks: string[];
}

/** Reads pg_stat_activity and pg_locks for `pid`; throws if no such backend exists. */
export async function backendActivity(prisma: PrismaClient, pid: number): Promise<BackendActivity> {
  const [row] = await prisma.$queryRaw<BackendActivity[]>`
    SELECT a.pid, a.state, a.wait_event_type AS "waitEventType", a.wait_event AS "waitEvent",
           pg_blocking_pids(a.pid) AS "blockingPids",
           ARRAY(SELECT l.locktype || ':' || l.mode FROM pg_locks l
                  WHERE l.pid = a.pid AND NOT l.granted ORDER BY 1) AS "ungrantedLocks"
      FROM pg_stat_activity a
     WHERE a.pid = ${pid}`;
  if (row === undefined) throw new Error(`No backend with pid ${String(pid)}.`);
  return row;
}

/**
 * Polls PostgreSQL until backend `pid` waits on a lock held by another backend, and returns
 * what PostgreSQL reported. The poll interval only paces the queries; the returned row is the
 * evidence. Throws after `timeoutMs` if the backend never waits.
 */
export async function waitUntilBlocked(
  prisma: PrismaClient,
  pid: number,
  timeoutMs = 10_000,
): Promise<BackendActivity> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const activity = await backendActivity(prisma, pid);
    if (activity.waitEventType === 'Lock' && activity.blockingPids.length > 0) return activity;
    if (Date.now() > deadline) {
      throw new Error(`Backend ${String(pid)} never waited on a lock.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
