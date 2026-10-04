// Integration test (real PostgreSQL, System Design §9.2) of the transaction
// helper: READ COMMITTED, sorted top-down row locks, rejected upward, descending
// and upgrade requests, post-commit callbacks (none after a caught statement
// error), the deadlock retry, and the hook points. Interleavings are forced
// with deferred promises and proven through pg_stat_activity and NOWAIT
// probes, never through timing.
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import {
  backendPid,
  canLockRow,
  deferred,
  waitUntilBlocked,
} from '../testing/integration/postgres-locks.js';
import {
  createWorkerClient,
  withDatabase,
  workerDatabaseName,
} from '../testing/integration/database.js';
import { createPrismaClient, type PrismaClient } from './prisma-client.js';
import { SqlState, sqlState } from './sql-state.js';
import { Prisma } from '../generated/prisma/client.js';
import {
  LockOrderError,
  runInTransaction,
  TransactionAbortedError,
  type Transaction,
} from './transaction.js';
import { uuidv7 } from './uuidv7.js';

const TABLE = 'harness_counters';
const TIMEOUT_MS = 30_000;

let db: PrismaClient;
let other: PrismaClient;
let observer: PrismaClient;

interface RecordingLogger {
  errors: string[];
  error(message: unknown): void;
}

function recordingLogger(): RecordingLogger {
  const errors: string[] = [];
  return {
    errors,
    error(message: unknown) {
      errors.push(String(message));
    },
  };
}

/** Inserts one harness row per name and returns the IDs in ascending order. */
async function seed(...names: string[]): Promise<string[]> {
  const ids = names.map(() => uuidv7()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  await db.harnessCounter.createMany({
    data: ids.map((id, index) => ({ id, name: names[index] ?? id })),
  });
  return ids;
}

async function valueOf(id: string): Promise<number> {
  return (await observer.harnessCounter.findUniqueOrThrow({ where: { id } })).value;
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (error: unknown) => error,
  );
}

beforeAll(() => {
  db = createWorkerClient();
  other = createWorkerClient();
  observer = createWorkerClient();
});

afterAll(async () => {
  await Promise.all([db.$disconnect(), other.$disconnect(), observer.$disconnect()]);
});

describe('runInTransaction: isolation level', () => {
  it(
    'runs at READ COMMITTED even when the database default is SERIALIZABLE',
    async () => {
      const database = workerDatabaseName();
      await observer.$executeRawUnsafe(
        `ALTER DATABASE "${database}" SET default_transaction_isolation = 'serializable'`,
      );
      // New connections pick up the database default.
      const fresh = createPrismaClient(withDatabase(database));
      try {
        const level = (t: Pick<PrismaClient, '$queryRaw'>) =>
          t.$queryRaw<{ level: string }[]>`
            SELECT current_setting('transaction_isolation') AS level`.then((r) => r[0]?.level);

        // Control: without the helper the default applies.
        expect(await fresh.$transaction((t) => level(t))).toBe('serializable');
        expect(await runInTransaction(fresh, (tx) => level(tx.db))).toBe('read committed');
      } finally {
        await fresh.$disconnect();
        await observer.$executeRawUnsafe(
          `ALTER DATABASE "${database}" RESET default_transaction_isolation`,
        );
      }
    },
    TIMEOUT_MS,
  );
});

describe('runInTransaction: lockRows', () => {
  it(
    'locks IDs in sorted order, whatever order they are passed in',
    async () => {
      const [a, b, c] = (await seed('a', 'b', 'c')) as [string, string, string];
      const aLocked = deferred<number>();
      const releaseA = deferred();
      const bPid = deferred<number>();

      // A holds the middle ID.
      const txA = other.$transaction(async (t) => {
        const pid = await backendPid(t);
        await t.$queryRaw`SELECT id FROM harness_counters WHERE id = ${b}::uuid FOR UPDATE`;
        aLocked.resolve(pid);
        await releaseA.promise;
      });
      const aPid = await aLocked.promise;

      const txB = runInTransaction(db, async (tx) => {
        bPid.resolve(await backendPid(tx.db));
        return tx.lockRows('card', TABLE, [c, a, b], 'update');
      });

      // B waits on A, holding the first ID and not the last one.
      await waitUntilBlocked(observer, await bPid.promise, aPid);
      expect(await canLockRow(observer, TABLE, a, 'update')).toBe(false);
      expect(await canLockRow(observer, TABLE, c, 'update')).toBe(true);

      releaseA.resolve();
      await txA;
      expect(await txB).toEqual([a, b, c]);
    },
    TIMEOUT_MS,
  );

  it(
    'takes FOR SHARE in share mode and FOR UPDATE in update mode',
    async () => {
      const [shared, exclusive] = (await seed('shared', 'exclusive')) as [string, string];
      await runInTransaction(db, async (tx) => {
        await tx.lockRows('card', TABLE, [shared], 'share');
        await tx.lockRows('entity', TABLE, [exclusive], 'update');
        expect(await canLockRow(observer, TABLE, shared, 'share')).toBe(true);
        expect(await canLockRow(observer, TABLE, shared, 'update')).toBe(false);
        expect(await canLockRow(observer, TABLE, exclusive, 'share')).toBe(false);
      });
      // Released at COMMIT.
      expect(await canLockRow(observer, TABLE, shared, 'update')).toBe(true);
      expect(await canLockRow(observer, TABLE, exclusive, 'update')).toBe(true);
    },
    TIMEOUT_MS,
  );

  it('returns the IDs of the rows found, deduplicated and lowercase', async () => {
    const [id] = (await seed('only')) as [string];
    const missing = uuidv7();
    const locked = await runInTransaction(db, (tx) =>
      tx.lockRows('card', TABLE, [missing, id.toUpperCase(), id], 'update'),
    );
    expect(locked).toEqual([id]);
  });

  it('accepts a top-down chain that starts at any level', async () => {
    const [id] = (await seed('chain')) as [string];
    await runInTransaction(db, async (tx) => {
      await tx.lockRows('organization', TABLE, [id], 'share');
      await tx.lockRows('workspace', TABLE, [id], 'share');
      await tx.lockRows('board', TABLE, [id], 'update');
      await tx.lockRows('board', TABLE, [id], 'share');
      await tx.lockRows('card', TABLE, [id], 'update');
      await tx.lockRows('entity', TABLE, [id], 'update');
    });
    // Retained-file cleanup starts at the card, in shared mode (§4.8.3).
    await runInTransaction(db, async (tx) => {
      await tx.lockRows('card', TABLE, [id], 'share');
      await tx.lockRows('entity', TABLE, [id], 'update');
    });
  });

  it('throws on a request that goes back up the hierarchy, and rolls back', async () => {
    const [id] = (await seed('upward')) as [string];
    const error = await rejection(
      runInTransaction(db, async (tx) => {
        await tx.db.harnessCounter.update({ where: { id }, data: { value: 1 } });
        await tx.lockRows('card', TABLE, [id], 'update');
        await tx.lockRows('board', TABLE, [id], 'update');
      }),
    );
    expect(error).toBeInstanceOf(LockOrderError);
    expect((error as Error).message).toMatch(/board requested after card/);
    expect(await valueOf(id)).toBe(0);
  });

  it('throws on an upgrade from SHARE to UPDATE at the same level', async () => {
    const [first, second] = (await seed('first', 'second')) as [string, string];
    const error = await rejection(
      runInTransaction(db, async (tx) => {
        await tx.lockRows('board', TABLE, [first], 'share');
        // Another row, same level: still an upgrade of the board level.
        await tx.lockRows('board', TABLE, [second], 'update');
      }),
    );
    expect(error).toBeInstanceOf(LockOrderError);
    expect((error as Error).message).toMatch(/board already locked FOR SHARE/);
  });

  it('throws when a later request at the same level goes back down the IDs', async () => {
    const [low, high] = (await seed('low', 'high')) as [string, string];
    const error = await rejection(
      runInTransaction(db, async (tx) => {
        await tx.lockRows('card', TABLE, [high], 'update');
        // Sorted within the level, not only within one request (ADR-0002).
        await tx.lockRows('card', TABLE, [low], 'update');
      }),
    );
    expect(error).toBeInstanceOf(LockOrderError);
    expect((error as Error).message).toMatch(
      /card IDs of harness_counters requested in descending/,
    );
  });

  it('accepts ascending IDs across requests at a level and a row requested again', async () => {
    const [a, b, c] = (await seed('a', 'b', 'c')) as [string, string, string];
    await runInTransaction(db, async (tx) => {
      await tx.lockRows('card', TABLE, [a], 'update');
      await tx.lockRows('card', TABLE, [b, a], 'update');
      await tx.lockRows('card', TABLE, [b], 'update');
      await tx.lockRows('card', TABLE, [c], 'update');
      // A new level starts its own order.
      await tx.lockRows('entity', TABLE, [a], 'update');
    });
  });

  it('rejects an invalid table name or a non-UUID ID before running SQL', async () => {
    await expect(
      runInTransaction(db, (tx) =>
        tx.lockRows('card', 'harness_counters; --', [uuidv7()], 'update'),
      ),
    ).rejects.toThrow(TypeError);
    await expect(
      runInTransaction(db, (tx) => tx.lockRows('card', TABLE, ['1 OR 1=1'], 'update')),
    ).rejects.toThrow(TypeError);
  });

  it('throws when the table is not the table of the level, in both directions (TD-001)', async () => {
    const id = uuidv7();
    // An upper level that names another table.
    await expect(
      runInTransaction(db, (tx) => tx.lockRows('organization', 'workspaces', [id], 'update')),
    ).rejects.toThrow(
      new LockOrderError(
        'Lock level mismatch: workspaces requested at the organization level ' +
          '(workspaces is the workspace level)',
      ),
    );
    await expect(
      runInTransaction(db, (tx) => tx.lockRows('workspace', 'users', [id], 'share')),
    ).rejects.toThrow(
      new LockOrderError(
        'Lock level mismatch: users requested at the workspace level ' +
          '(entity rows are locked at the entity level)',
      ),
    );
    // The entity level that names an upper table: the gap TD-001 recorded, an
    // organization declared as an entity row after a workspace.
    await expect(
      runInTransaction(db, async (tx) => {
        await tx.lockRows('workspace', 'workspaces', [id], 'share');
        await tx.lockRows('entity', 'organizations', [id], 'update');
      }),
    ).rejects.toThrow(
      new LockOrderError(
        'Lock level mismatch: organizations requested at the entity level ' +
          '(organizations is the organization level)',
      ),
    );
    // Each upper table at its own level, and any other table at entity, pass.
    await runInTransaction(db, async (tx) => {
      await tx.lockRows('organization', 'organizations', [id], 'share');
      await tx.lockRows('workspace', 'workspaces', [id], 'update');
      await tx.lockRows('entity', 'users', [id], 'update');
    });
  });
});

describe('runInTransaction: post-commit callbacks and errors', () => {
  it('runs callbacks in order after COMMIT, when the rows are visible to others', async () => {
    const id = uuidv7();
    const seen: (number | undefined)[] = [];
    const result = await runInTransaction(db, async (tx) => {
      await tx.db.harnessCounter.create({ data: { id, name: 'committed', value: 7 } });
      tx.afterCommit(async () => {
        seen.push((await other.harnessCounter.findUnique({ where: { id } }))?.value);
      });
      tx.afterCommit(() => {
        seen.push(-1);
      });
      return 'done';
    });
    expect(result).toBe('done');
    expect(seen).toEqual([7, -1]);
  });

  it('does not run callbacks when the work throws', async () => {
    const id = uuidv7();
    let called = false;
    await expect(
      runInTransaction(db, async (tx) => {
        await tx.db.harnessCounter.create({ data: { id, name: 'rolled-back' } });
        tx.afterCommit(() => {
          called = true;
        });
        throw new Error('work failed');
      }),
    ).rejects.toThrow('work failed');
    expect(called).toBe(false);
    expect(await observer.harnessCounter.count()).toBe(0);
  });

  it('does not run callbacks when COMMIT fails, and classifies the COMMIT error', async () => {
    let called = false;
    const error = await rejection(
      runInTransaction(db, async (tx) => {
        // A deferred UNIQUE fails at COMMIT, not at the INSERT (ERR-005).
        await tx.db.$executeRawUnsafe(
          'CREATE TEMP TABLE commit_probe (k int UNIQUE DEFERRABLE INITIALLY DEFERRED) ON COMMIT DROP',
        );
        await tx.db.$executeRawUnsafe('INSERT INTO commit_probe VALUES (1), (1)');
        await tx.db.harnessCounter.create({ data: { id: uuidv7(), name: 'commit-fails' } });
        tx.afterCommit(() => {
          called = true;
        });
      }),
    );
    // The COMMIT shape: a bare DriverAdapterError, not a known request error.
    expect(error).not.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect(sqlState(error)).toBe(SqlState.uniqueViolation);
    expect(called).toBe(false);
    expect(await observer.harnessCounter.count()).toBe(0);
  });

  it('throws instead of reporting success when the work caught a statement error', async () => {
    const id = uuidv7();
    const logger = recordingLogger();
    let called = false;
    const error = await rejection(
      runInTransaction(
        db,
        async (tx) => {
          await tx.db.harnessCounter.create({ data: { id, name: 'before-the-error' } });
          try {
            await tx.db.harnessCounter.create({ data: { id: uuidv7(), name: '   ' } });
          } catch {
            // Swallowed: PostgreSQL has aborted the transaction all the same.
          }
          tx.afterCommit(() => {
            called = true;
          });
          return 'looks fine';
        },
        { logger },
      ),
    );
    expect(error).toBeInstanceOf(TransactionAbortedError);
    expect(sqlState((error as Error).cause)).toBe(SqlState.inFailedSqlTransaction);
    expect(called).toBe(false);
    expect(logger.errors).toEqual([
      'Transaction rolled back on attempt 1: the work caught an SQL error (SQLSTATE 25P02 before COMMIT)',
    ]);
    expect(await observer.harnessCounter.count()).toBe(0);
  });

  it('classifies a statement error, the other error shape', async () => {
    const error = await rejection(
      runInTransaction(db, (tx) =>
        tx.db.harnessCounter.create({ data: { id: uuidv7(), name: '   ' } }),
      ),
    );
    expect(error).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect(sqlState(error)).toBe(SqlState.checkViolation);
  });

  it('logs a failing callback without its message and still runs the others', async () => {
    const logger = recordingLogger();
    const ran: string[] = [];
    const result = await runInTransaction(
      db,
      (tx) => {
        tx.afterCommit(() => {
          throw new RangeError('content that must not be logged');
        });
        tx.afterCommit(() => {
          ran.push('second');
        });
        return Promise.resolve(42);
      },
      { logger },
    );
    expect(result).toBe(42);
    expect(ran).toEqual(['second']);
    expect(logger.errors).toEqual(['Post-commit callback 1 failed after COMMIT (RangeError)']);
  });

  it('refuses lockRows and afterCommit after the transaction ended', async () => {
    const [id] = (await seed('ended')) as [string];
    let leaked: Transaction | undefined;
    await runInTransaction(db, (tx) => {
      leaked = tx;
      return Promise.resolve();
    });
    expect(() => {
      leaked?.afterCommit(() => undefined);
    }).toThrow('The transaction has already ended');
    await expect(leaked?.lockRows('card', TABLE, [id], 'update')).rejects.toThrow(
      'The transaction has already ended',
    );
  });
});

describe('runInTransaction: deadlock retry', () => {
  /**
   * A partner transaction that deadlocks with one attempt of the helper: it
   * locks `own`, and once the attempt holds `victimRow` it updates that row and
   * waits. The attempt then closes the cycle by updating `own`. PostgreSQL runs
   * the deadlock check once per wait, after deadlock_timeout; the attempt waits
   * last and has the short timeout, so it is always the one aborted.
   */
  function partner(own: string, victimRow: string) {
    const locked = deferred<number>();
    const go = deferred();
    const done = other.$transaction(
      async (t) => {
        await t.$executeRawUnsafe(`SET LOCAL deadlock_timeout = '10s'`);
        const pid = await backendPid(t);
        await t.$queryRaw`SELECT id FROM harness_counters WHERE id = ${own}::uuid FOR UPDATE`;
        locked.resolve(pid);
        await go.promise;
        await t.$executeRaw`UPDATE harness_counters SET value = value + 100 WHERE id = ${victimRow}::uuid`;
      },
      { timeout: 20_000 },
    );
    return { locked, go, done };
  }

  /**
   * The helper's work: lock `victimRow` and add 1 to it, then add 10 to the
   * attempt's partner row. When the attempt has a partner, it first waits until
   * PostgreSQL shows the partner blocked on this attempt.
   *
   * A retry first waits until the previous attempt's partner has committed
   * (ERR-020). After the abort, `victimRow` still carries the aborted attempt's
   * xmax, which a new locker takes without queueing, so the retry could lock it
   * before the woken partner does and close a second, unintended deadlock.
   */
  function victimWork(
    victimRow: string,
    partnerRows: readonly string[],
    partners: readonly ReturnType<typeof partner>[],
    callbacks: number[],
  ) {
    return async (tx: Transaction): Promise<number> => {
      await partners[tx.attempt - 2]?.done;
      await tx.db.$executeRawUnsafe(`SET LOCAL deadlock_timeout = '100ms'`);
      await tx.lockRows('card', TABLE, [victimRow], 'update');
      tx.afterCommit(() => {
        callbacks.push(tx.attempt);
      });
      await tx.db
        .$executeRaw`UPDATE harness_counters SET value = value + 1 WHERE id = ${victimRow}::uuid`;
      const p = partners[tx.attempt - 1];
      if (p !== undefined) {
        const partnerPid = await p.locked.promise;
        p.go.resolve();
        await waitUntilBlocked(observer, partnerPid, await backendPid(tx.db));
      }
      const target = partnerRows[tx.attempt - 1] ?? partnerRows[0] ?? '';
      await tx.db
        .$executeRaw`UPDATE harness_counters SET value = value + 10 WHERE id = ${target}::uuid`;
      return tx.attempt;
    };
  }

  it(
    'retries a deadlock abort once, logs it as an error, and runs only the committed attempt’s callbacks',
    async () => {
      const [v, p] = (await seed('victim', 'partner')) as [string, string];
      const logger = recordingLogger();
      const callbacks: number[] = [];
      const first = partner(p, v);

      const attempt = await runInTransaction(db, victimWork(v, [p], [first], callbacks), {
        logger,
      });
      await first.done;

      expect(attempt).toBe(2);
      expect(callbacks).toEqual([2]);
      expect(logger.errors).toEqual([
        'Deadlock detected (SQLSTATE 40P01) on attempt 1 of 2; retrying the transaction',
      ]);
      // The partner's +100 and the second attempt's +1 on v; +10 on p once.
      expect(await valueOf(v)).toBe(101);
      expect(await valueOf(p)).toBe(10);
    },
    TIMEOUT_MS,
  );

  it(
    'does not commit silently when the work caught the deadlock',
    async () => {
      const [v, p] = (await seed('victim', 'partner')) as [string, string];
      const logger = recordingLogger();
      const callbacks: number[] = [];
      const first = partner(p, v);
      const work = victimWork(v, [p], [first], callbacks);

      const error = await rejection(
        runInTransaction(
          db,
          async (tx) => {
            try {
              return await work(tx);
            } catch {
              return 0; // Swallowed deadlock: must neither commit nor retry.
            }
          },
          { logger },
        ),
      );
      await first.done;

      expect(error).toBeInstanceOf(TransactionAbortedError);
      expect(callbacks).toEqual([]);
      expect(logger.errors).toEqual([
        'Transaction rolled back on attempt 1: the work caught an SQL error (SQLSTATE 25P02 before COMMIT)',
      ]);
      // Only the partner committed.
      expect(await valueOf(v)).toBe(100);
      expect(await valueOf(p)).toBe(0);
    },
    TIMEOUT_MS,
  );

  it(
    'gives up after the bounded retry and rethrows the deadlock',
    async () => {
      const [v, p1, p2] = (await seed('victim', 'partner-1', 'partner-2')) as [
        string,
        string,
        string,
      ];
      const logger = recordingLogger();
      const callbacks: number[] = [];
      const partners = [partner(p1, v)];

      const outcome = rejection(
        runInTransaction(
          db,
          async (tx) => {
            // The second partner starts only once the first attempt has been
            // aborted, so it cannot block the first partner on v.
            if (tx.attempt === 2) partners.push(partner(p2, v));
            return victimWork(v, [p1, p2], partners, callbacks)(tx);
          },
          { logger },
        ),
      );
      const error = await outcome;
      await Promise.all(partners.map((p) => p.done));

      expect(sqlState(error)).toBe(SqlState.deadlockDetected);
      expect(callbacks).toEqual([]);
      expect(logger.errors).toEqual([
        'Deadlock detected (SQLSTATE 40P01) on attempt 1 of 2; retrying the transaction',
        'Deadlock detected (SQLSTATE 40P01) on attempt 2 of 2; giving up',
      ]);
      // Only the partners committed.
      expect(await valueOf(v)).toBe(200);
      expect(await valueOf(p1)).toBe(0);
      expect(await valueOf(p2)).toBe(0);
    },
    TIMEOUT_MS,
  );
});

describe('runInTransaction: hook points', () => {
  it('calls beforeLock and afterLock around each lock, and beforeCommit before COMMIT', async () => {
    const [board, card] = (await seed('board', 'card')) as [string, string];
    const id = uuidv7();
    const events: string[] = [];
    await runInTransaction(
      db,
      async (tx) => {
        await tx.db.harnessCounter.create({ data: { id, name: 'hooked' } });
        await tx.lockRows('board', TABLE, [board], 'share');
        await tx.lockRows('card', TABLE, [card], 'update');
        events.push('work returned');
        tx.afterCommit(() => {
          events.push('after commit');
        });
      },
      {
        hooks: {
          async beforeLock(_tx, request) {
            const free = await canLockRow(observer, TABLE, request.ids[0] ?? '', 'update');
            events.push(`before ${request.level} ${request.mode} (row free: ${String(free)})`);
          },
          async afterLock(_tx, request) {
            const free = await canLockRow(observer, TABLE, request.ids[0] ?? '', 'update');
            events.push(`after ${request.level} ${request.mode} (row free: ${String(free)})`);
          },
          async beforeCommit(tx) {
            const visible = await observer.harnessCounter.count({ where: { id } });
            events.push(
              `before commit, attempt ${String(tx.attempt)} (visible: ${String(visible)})`,
            );
          },
        },
      },
    );
    expect(events).toEqual([
      'before board share (row free: true)',
      'after board share (row free: false)',
      'before card update (row free: true)',
      'after card update (row free: false)',
      'work returned',
      'before commit, attempt 1 (visible: 0)',
      'after commit',
    ]);
  });
});
