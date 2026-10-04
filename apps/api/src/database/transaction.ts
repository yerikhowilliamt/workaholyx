// The transaction helper every business transaction goes through (ADR-0002,
// System Design §4.8.3):
// - READ COMMITTED interactive transactions;
// - explicit row locks taken top-down (organization → workspace → board →
//   card → entity rows), sorted by ID within a level (per table); a request
//   that goes back up the hierarchy, goes back down the IDs of a level, or
//   upgrades SHARE to UPDATE at a level, throws; the four upper levels are
//   tied to their tables, so a row cannot be declared at another level;
// - a deadlock abort is logged as an error and the whole transaction is run
//   again once, so every business condition is rechecked;
// - post-commit callbacks (realtime publishing plugs in here in B3) run only
//   after COMMIT has succeeded. A statement error that the work caught leaves
//   the transaction aborted, and PostgreSQL answers COMMIT with ROLLBACK and
//   no error; the helper checks for that before COMMIT and throws instead of
//   reporting success.
// The hooks are the named points the test barrier (B0.8) attaches to; they are
// absent outside tests.
import { Logger, type LoggerService } from '@nestjs/common';

import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import { SqlState, sqlState } from './sql-state.js';

/** Lock levels, top of the hierarchy first. */
export const LOCK_LEVELS = ['organization', 'workspace', 'board', 'card', 'entity'] as const;
export type LockLevel = (typeof LOCK_LEVELS)[number];

/**
 * The table of each upper level (ERD names; TD-001). A request at one of these
 * levels must name its table, and `entity` may name none of them, so a caller
 * cannot declare a row at another level and slip past the order check.
 */
export const LEVEL_TABLES = {
  organization: 'organizations',
  workspace: 'workspaces',
  board: 'boards',
  card: 'cards',
} as const satisfies Record<Exclude<LockLevel, 'entity'>, string>;

/**
 * The B0 test-harness table (B0.5; not an ERD entity), allowed at every level
 * so that the helper's own tests can exercise each level, including board and
 * card before B2 creates those tables. No production path locks it.
 */
export const HARNESS_TABLE = 'harness_counters';

/** `update` is `FOR UPDATE`, `share` is `FOR SHARE`. */
export type LockMode = 'update' | 'share';

/** Retries after a deadlock abort: ADR-0002 allows one bounded retry. */
export const DEADLOCK_RETRIES = 1;

export interface LockRequest {
  readonly level: LockLevel;
  readonly table: string;
  /** Deduplicated, lowercase and sorted: the order the rows are locked in. */
  readonly ids: readonly string[];
  readonly mode: LockMode;
}

export interface Transaction {
  /** The Prisma client bound to this transaction. */
  readonly db: Prisma.TransactionClient;
  /** 1 for the first run, 2 for the run after a deadlock abort. */
  readonly attempt: number;
  /**
   * Locks the rows of `table` whose `id` is in `ids`, in ascending ID order,
   * and returns the IDs of the rows found. Throws a LockOrderError, before any
   * SQL runs, when `table` is not the table of `level` (LEVEL_TABLES), when
   * `level` is above a level this transaction already locked,
   * when `mode` is `update` at a level already locked in `share` mode, or when
   * an ID not yet locked is not above every ID already requested for `table`
   * at `level` (IDs are sorted within a level, not only within a request).
   */
  lockRows(
    level: LockLevel,
    table: string,
    ids: readonly string[],
    mode: LockMode,
  ): Promise<string[]>;
  /** Registers a callback that runs only after this transaction commits. */
  afterCommit(callback: PostCommitCallback): void;
}

export type PostCommitCallback = () => Promise<void> | void;

/** Named points the test barrier (B0.8) waits at. */
export interface TransactionHooks {
  beforeLock?(tx: Transaction, request: LockRequest): Promise<void> | void;
  afterLock?(tx: Transaction, request: LockRequest): Promise<void> | void;
  /** After the work has returned, before COMMIT. */
  beforeCommit?(tx: Transaction): Promise<void> | void;
}

export interface TransactionOptions {
  hooks?: TransactionHooks;
  logger?: Pick<LoggerService, 'error'>;
}

/** A lock request that breaks the top-down order of ADR-0002. */
export class LockOrderError extends Error {
  override readonly name = 'LockOrderError';
}

/**
 * The work returned normally, but a statement inside it failed and the error
 * was caught, so PostgreSQL had already aborted the transaction. Nothing was
 * committed. Work must let SQL errors propagate (or avoid them, for example
 * with `ON CONFLICT`); this error is not retried.
 */
export class TransactionAbortedError extends Error {
  override readonly name = 'TransactionAbortedError';
}

const TABLE_NAME = /^[a-z_][a-z0-9_]*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const defaultLogger = new Logger('Transaction');

/**
 * Runs `work` in a READ COMMITTED transaction. A deadlock abort (40P01) is
 * logged as an error and `work` runs again, at most DEADLOCK_RETRIES times;
 * any other error is rethrown unchanged. Post-commit callbacks of the attempt
 * that committed then run in registration order; a failing callback is logged
 * and does not affect the others or the result.
 */
export async function runInTransaction<T>(
  db: PrismaClient,
  work: (tx: Transaction) => Promise<T>,
  options: TransactionOptions = {},
): Promise<T> {
  const logger = options.logger ?? defaultLogger;
  for (let attempt = 1; ; attempt += 1) {
    const callbacks: PostCommitCallback[] = [];
    let result: T;
    try {
      result = await db.$transaction(
        async (client) => {
          const scope = new TransactionScope(client, attempt, callbacks, options.hooks);
          try {
            const value = await work(scope);
            await options.hooks?.beforeCommit?.(scope);
            await assertNotAborted(client);
            return value;
          } finally {
            scope.close();
          }
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
      );
    } catch (error) {
      if (error instanceof TransactionAbortedError) {
        logger.error(
          `Transaction rolled back on attempt ${String(attempt)}: the work caught an SQL error ` +
            `(SQLSTATE ${SqlState.inFailedSqlTransaction} before COMMIT)`,
        );
      }
      if (sqlState(error) !== SqlState.deadlockDetected) throw error;
      const retrying = attempt <= DEADLOCK_RETRIES;
      // A deadlock means some path broke the lock order: a bug (System Design §4.8.3).
      logger.error(
        `Deadlock detected (SQLSTATE ${SqlState.deadlockDetected}) on attempt ${String(attempt)} ` +
          `of ${String(DEADLOCK_RETRIES + 1)}; ${retrying ? 'retrying the transaction' : 'giving up'}`,
      );
      if (!retrying) throw error;
      continue;
    }
    await runPostCommit(callbacks, logger);
    return result;
  }
}

/**
 * Throws a TransactionAbortedError when an earlier statement aborted the
 * transaction: COMMIT would then roll back without an error (SQLSTATE 25P02 on
 * any further statement is the only signal).
 */
async function assertNotAborted(client: Prisma.TransactionClient): Promise<void> {
  try {
    await client.$queryRawUnsafe('SELECT 1');
  } catch (error) {
    if (sqlState(error) !== SqlState.inFailedSqlTransaction) throw error;
    throw new TransactionAbortedError(
      'The transaction was aborted by an SQL error that the work caught; it was rolled back',
      { cause: error },
    );
  }
}

async function runPostCommit(
  callbacks: readonly PostCommitCallback[],
  logger: Pick<LoggerService, 'error'>,
): Promise<void> {
  for (const [index, callback] of callbacks.entries()) {
    try {
      await callback();
    } catch (error) {
      // The data is committed; report the failure without its message, which
      // may carry content (System Design §7.4).
      const name = error instanceof Error ? error.name : typeof error;
      logger.error(`Post-commit callback ${String(index + 1)} failed after COMMIT (${name})`);
    }
  }
}

class TransactionScope implements Transaction {
  /** Deepest level locked so far, as an index into LOCK_LEVELS; -1 before the first lock. */
  private deepest = -1;
  private readonly sharedLevels = new Set<LockLevel>();
  /** Per `level:table`: the IDs requested so far and the highest of them. */
  private readonly requested = new Map<string, { ids: Set<string>; highest: string }>();
  private open = true;

  constructor(
    readonly db: Prisma.TransactionClient,
    readonly attempt: number,
    private readonly callbacks: PostCommitCallback[],
    private readonly hooks: TransactionHooks | undefined,
  ) {}

  async lockRows(
    level: LockLevel,
    table: string,
    ids: readonly string[],
    mode: LockMode,
  ): Promise<string[]> {
    this.assertOpen();
    const request: LockRequest = { level, table, ids: normalizeIds(ids), mode };
    if (!TABLE_NAME.test(table)) throw new TypeError(`Invalid table name for lockRows: ${table}`);
    checkLevelTable(level, table);
    this.checkOrder(level, table, request.ids, mode);

    await this.hooks?.beforeLock?.(this, request);
    const rows =
      request.ids.length === 0
        ? []
        : await this.db.$queryRawUnsafe<{ id: string }[]>(
            `SELECT id::text AS id FROM "${table}" WHERE id = ANY($1::uuid[]) ` +
              `ORDER BY id FOR ${mode === 'update' ? 'UPDATE' : 'SHARE'}`,
            request.ids,
          );
    await this.hooks?.afterLock?.(this, request);
    return rows.map((row) => row.id);
  }

  afterCommit(callback: PostCommitCallback): void {
    this.assertOpen();
    this.callbacks.push(callback);
  }

  close(): void {
    this.open = false;
  }

  private checkOrder(
    level: LockLevel,
    table: string,
    ids: readonly string[],
    mode: LockMode,
  ): void {
    const index = LOCK_LEVELS.indexOf(level);
    if (index < this.deepest) {
      throw new LockOrderError(
        `Lock order violation: ${level} requested after ${LOCK_LEVELS[this.deepest] ?? ''} ` +
          '(locks go top-down: organization → workspace → board → card → entity)',
      );
    }
    if (mode === 'update' && this.sharedLevels.has(level)) {
      throw new LockOrderError(
        `Lock upgrade forbidden: ${level} already locked FOR SHARE in this transaction`,
      );
    }
    // Two transactions that lock the same rows of a level in different orders
    // can deadlock, so IDs ascend across requests too. Re-requesting a row
    // already held takes no new lock and is allowed.
    const key = `${level}:${table}`;
    const previous = this.requested.get(key);
    const fresh = previous === undefined ? ids : ids.filter((id) => !previous.ids.has(id));
    const lowest = fresh[0];
    if (previous !== undefined && lowest !== undefined && lowest < previous.highest) {
      throw new LockOrderError(
        `Lock order violation: ${level} IDs of ${table} requested in descending order ` +
          '(IDs are sorted within a level)',
      );
    }
    this.deepest = index;
    if (mode === 'share') this.sharedLevels.add(level);
    const highest = fresh.at(-1);
    if (previous === undefined) {
      this.requested.set(key, { ids: new Set(ids), highest: ids.at(-1) ?? '' });
    } else if (highest !== undefined) {
      for (const id of fresh) previous.ids.add(id);
      previous.highest = highest;
    }
  }

  private assertOpen(): void {
    if (!this.open) throw new Error('The transaction has already ended');
  }
}

function checkLevelTable(level: LockLevel, table: string): void {
  if (table === HARNESS_TABLE) return;
  const upper = Object.entries(LEVEL_TABLES).find(([, name]) => name === table)?.[0];
  if (level === 'entity' ? upper !== undefined : LEVEL_TABLES[level] !== table) {
    throw new LockOrderError(
      `Lock level mismatch: ${table} requested at the ${level} level ` +
        `(${upper === undefined ? 'entity rows are locked at the entity level' : `${table} is the ${upper} level`})`,
    );
  }
}

/**
 * Throws the TypeError lockRows throws for a non-UUID ID. For a caller that
 * runs SQL with the IDs before it locks them, so a bad ID fails the same way
 * and before any SQL.
 */
export function assertLockIds(ids: readonly string[]): void {
  for (const id of ids) {
    if (!UUID.test(id.toLowerCase())) throw new TypeError('lockRows accepts UUIDs only');
  }
}

function normalizeIds(ids: readonly string[]): string[] {
  const normalized = [...new Set(ids.map((id) => id.toLowerCase()))];
  assertLockIds(normalized);
  // Lowercase hex strings sort like PostgreSQL's uuid ordering (byte order).
  return normalized.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
