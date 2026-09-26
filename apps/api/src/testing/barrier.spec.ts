// Unit tests of the barrier's own logic, without a database. The interleaving
// self-test on real PostgreSQL is barrier.int-spec.ts.
import { describe, expect, it } from '@jest/globals';

import type { LockRequest, Transaction } from '../database/transaction.js';
import { Barrier } from './barrier.js';

const tx = { attempt: 1 } as Transaction;
const request: LockRequest = { level: 'card', table: 'harness_counters', ids: [], mode: 'update' };

/** Lets every pending promise callback run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Tracks whether `promise` has settled. */
function track(promise: Promise<unknown>): { done: boolean } {
  const state = { done: false };
  void promise.then(() => {
    state.done = true;
  });
  return state;
}

describe('Barrier', () => {
  it('holds an arrival until the checkpoint is released', async () => {
    const barrier = new Barrier();
    const arrival = track(barrier.arrive('a'));

    await barrier.reached('a');
    await settle();
    expect(barrier.hasReached('a')).toBe(true);
    expect(arrival.done).toBe(false);

    barrier.release('a');
    await settle();
    expect(arrival.done).toBe(true);
  });

  it('lets an arrival through at once when the checkpoint was released before it', async () => {
    const barrier = new Barrier();
    barrier.release('a');
    await barrier.arrive('a');
    expect(barrier.hasReached('a')).toBe(true);
  });

  it('keeps a checkpoint reached and released for every later waiter (ERR-008)', async () => {
    const barrier = new Barrier();
    const first = barrier.arrive('a');
    barrier.release('a');
    await first;

    // A waiter that looks only now still sees the signal, and a second
    // arrival (for example the attempt after a deadlock retry) does not wait.
    await barrier.reached('a', 50);
    await barrier.arrive('a');
  });

  it('keeps checkpoints independent', async () => {
    const barrier = new Barrier();
    const a = track(barrier.arrive('a'));
    const b = track(barrier.arrive('b'));

    barrier.release('b');
    await settle();
    expect(a.done).toBe(false);
    expect(b.done).toBe(true);

    barrier.release('a');
    await settle();
    expect(a.done).toBe(true);
  });

  it('rejects reached() with a clear error when nothing arrives in time', async () => {
    const barrier = new Barrier();
    await expect(barrier.reached('never', 20)).rejects.toThrow(
      'checkpoint "never" was not reached within 20 ms',
    );
  });

  it('rejects a pending reached() at once when a tracked transaction fails', async () => {
    const barrier = new Barrier();
    const cause = new Error('work failed');
    const failing = Promise.reject(cause);
    const pending = barrier.reached('never', 60_000);
    await expect(barrier.track(failing)).rejects.toBe(cause);

    await expect(pending).rejects.toMatchObject({
      message: 'checkpoint "never" was not reached: a tracked transaction failed',
      cause,
    });
    // A later wait fails the same way; a reached checkpoint still resolves.
    await expect(barrier.reached('later', 60_000)).rejects.toMatchObject({ cause });
    void barrier.arrive('seen');
    await barrier.reached('seen', 60_000);
    barrier.releaseAll();
  });

  it('track() returns the promise unchanged and a fulfilled one does not fail reached()', async () => {
    const barrier = new Barrier();
    const done = Promise.resolve(7);
    expect(barrier.track(done)).toBe(done);
    await done;
    await expect(barrier.reached('never', 20)).rejects.toThrow(
      'checkpoint "never" was not reached within 20 ms',
    );
  });

  it('releaseAll releases current and later checkpoints', async () => {
    const barrier = new Barrier();
    const pending = barrier.arrive('a');
    barrier.releaseAll();
    await pending;
    await barrier.arrive('created-after');
  });

  it('maps the transaction hook points to checkpoints', async () => {
    const barrier = new Barrier();
    const hooks = barrier.hooks({
      beforeLock: 'before-lock',
      afterLock: (t, r) => (r.table === 'other' ? 'unused' : `after-lock:${String(t.attempt)}`),
      beforeCommit: 'before-commit',
    });

    const beforeLock = track(Promise.resolve(hooks.beforeLock?.(tx, request)));
    const afterLock = track(Promise.resolve(hooks.afterLock?.(tx, request)));
    const beforeCommit = track(Promise.resolve(hooks.beforeCommit?.(tx)));
    await Promise.all([
      barrier.reached('before-lock'),
      barrier.reached('after-lock:1'),
      barrier.reached('before-commit'),
    ]);
    await settle();
    expect([beforeLock.done, afterLock.done, beforeCommit.done]).toEqual([false, false, false]);

    barrier.releaseAll();
    await settle();
    expect([beforeLock.done, afterLock.done, beforeCommit.done]).toEqual([true, true, true]);
    expect(barrier.hasReached('unused')).toBe(false);
  });

  it('passes a point whose checkpoint function returns undefined, and omits unmapped hooks', async () => {
    const barrier = new Barrier();
    const hooks = barrier.hooks({ afterLock: () => undefined });
    await hooks.afterLock?.(tx, request);
    expect(Object.keys(hooks)).toEqual(['afterLock']);
  });
});
