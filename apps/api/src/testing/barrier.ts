// Test-only barrier for forced interleavings (System Design §9.2): named
// checkpoints that a transaction reaches through the runInTransaction hooks
// (B0.7) and waits at until the test releases them. It lives under
// src/testing/, which the build excludes, so production code cannot import it;
// without hooks, runInTransaction runs nothing at these points.
//
// A checkpoint's state only moves forward, and is never cleared: once reached
// it stays reached, and once released it stays released (ERR-008: the last
// signal must stay readable until every waiter has seen it). A later arrival at
// a released checkpoint, for example the attempt after a deadlock retry,
// passes without waiting.
//
// Wrap each paused transaction in track(): when one fails before reaching its
// checkpoint, a pending reached() rejects at once with that error as its
// cause, instead of waiting for its timeout.
//
// Usage:
//
//   const barrier = new Barrier();
//   try {
//     const a = barrier.track(
//       runInTransaction(db, work, {
//         hooks: barrier.hooks({ beforeCommit: 'A:before-commit' }),
//       }),
//     );
//     await barrier.reached('A:before-commit'); // A holds its locks, not committed
//     // ... start B, prove it waits (waitUntilBlocked), inspect state ...
//     barrier.release('A:before-commit');
//     await a;
//   } finally {
//     barrier.releaseAll(); // never leave a transaction paused after a failure
//   }
import type { LockRequest, Transaction, TransactionHooks } from '../database/transaction.js';

/** A checkpoint name, or a function choosing one (`undefined` passes the point without waiting). */
export type LockPoint = string | ((tx: Transaction, request: LockRequest) => string | undefined);
export type CommitPoint = string | ((tx: Transaction) => string | undefined);

/** The hook points of runInTransaction, each mapped to a checkpoint. */
export interface BarrierPoints {
  beforeLock?: LockPoint;
  afterLock?: LockPoint;
  beforeCommit?: CommitPoint;
}

const DEFAULT_REACHED_TIMEOUT_MS = 10_000;

class Checkpoint {
  isReached = false;
  isReleased = false;
  readonly reached: Promise<void>;
  readonly released: Promise<void>;
  private resolveReached!: () => void;
  private resolveReleased!: () => void;

  constructor() {
    this.reached = new Promise((resolve) => {
      this.resolveReached = resolve;
    });
    this.released = new Promise((resolve) => {
      this.resolveReleased = resolve;
    });
  }

  markReached(): void {
    this.isReached = true;
    this.resolveReached();
  }

  release(): void {
    this.isReleased = true;
    this.resolveReleased();
  }
}

export class Barrier {
  private readonly checkpoints = new Map<string, Checkpoint>();
  /** Set by releaseAll: every checkpoint, including later ones, is released. */
  private open = false;
  /** Rejects with the error of the first tracked promise that rejects. */
  private readonly failed: Promise<never>;
  private rejectFailed!: (error: unknown) => void;

  constructor() {
    this.failed = new Promise<never>((_, reject) => {
      this.rejectFailed = reject;
    });
    // Observed only through reached(); never an unhandled rejection.
    this.failed.catch(() => undefined);
  }

  /**
   * Watches a transaction the test pauses and returns it unchanged. If it
   * rejects, every pending and later reached() of a checkpoint not yet reached
   * rejects at once, with its error as the cause. The test still awaits the
   * returned promise for the result.
   */
  track<T>(promise: Promise<T>): Promise<T> {
    promise.catch((error: unknown) => {
      this.rejectFailed(error);
    });
    return promise;
  }

  /** TransactionHooks that stop at the named checkpoints. */
  hooks(points: BarrierPoints): TransactionHooks {
    const hooks: TransactionHooks = {};
    const { beforeLock, afterLock, beforeCommit } = points;
    if (beforeLock !== undefined) {
      hooks.beforeLock = (tx, request) => this.pass(pick(beforeLock, tx, request));
    }
    if (afterLock !== undefined) {
      hooks.afterLock = (tx, request) => this.pass(pick(afterLock, tx, request));
    }
    if (beforeCommit !== undefined) {
      hooks.beforeCommit = (tx) =>
        this.pass(typeof beforeCommit === 'string' ? beforeCommit : beforeCommit(tx));
    }
    return hooks;
  }

  /**
   * Marks `name` as reached and waits until it is released. Hooks call this;
   * a test may call it directly for a checkpoint outside runInTransaction.
   */
  async arrive(name: string): Promise<void> {
    const checkpoint = this.checkpoint(name);
    checkpoint.markReached();
    await checkpoint.released;
  }

  /**
   * Resolves once a transaction has reached `name` (at once if one already
   * has). Rejects at once when a tracked transaction has failed, and otherwise
   * after `timeoutMs`, so a path that never gets there fails the test instead
   * of hanging it.
   */
  async reached(name: string, timeoutMs = DEFAULT_REACHED_TIMEOUT_MS): Promise<void> {
    const checkpoint = this.checkpoint(name);
    if (checkpoint.isReached) return;
    const failed = this.failed.catch((error: unknown) => {
      throw new Error(`checkpoint "${name}" was not reached: a tracked transaction failed`, {
        cause: error,
      });
    });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`checkpoint "${name}" was not reached within ${String(timeoutMs)} ms`));
      }, timeoutMs);
    });
    try {
      await Promise.race([checkpoint.reached, failed, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Whether a transaction has reached `name`. */
  hasReached(name: string): boolean {
    return this.checkpoints.get(name)?.isReached ?? false;
  }

  /** Lets every current and later arrival at `name` continue. Releasing before arrival is allowed. */
  release(name: string): void {
    this.checkpoint(name).release();
  }

  /** Releases every checkpoint, including ones not created yet. Call it in `finally`. */
  releaseAll(): void {
    this.open = true;
    for (const checkpoint of this.checkpoints.values()) checkpoint.release();
  }

  private async pass(name: string | undefined): Promise<void> {
    if (name !== undefined) await this.arrive(name);
  }

  private checkpoint(name: string): Checkpoint {
    let checkpoint = this.checkpoints.get(name);
    if (checkpoint === undefined) {
      checkpoint = new Checkpoint();
      if (this.open) checkpoint.release();
      this.checkpoints.set(name, checkpoint);
    }
    return checkpoint;
  }
}

function pick(point: LockPoint, tx: Transaction, request: LockRequest): string | undefined {
  return typeof point === 'string' ? point : point(tx, request);
}
