import { Logger } from '@nestjs/common';
import { Prisma, type PrismaClient } from '../../generated/prisma/client';
import { exceptionDetails, LogEvent } from '../logging/logger.module';
import { LockOrderTracker, type LockLevel, type LockMode } from './lock-order';

// The transaction helper (ADR-0002, System Design §4.8.3). Every business transaction runs at
// READ COMMITTED and takes its row locks through lockRows, which enforces the lock order of
// lock-order.ts. Callbacks registered with afterCommit run only once COMMIT has succeeded.
//
//   const card = await runInTransaction(prisma, async ({ tx, lockRows, afterCommit }) => {
//     await lockRows('organization', 'organizations', [organizationId], 'SHARE');
//     await lockRows('board', 'boards', [boardId], 'UPDATE');
//     const [locked] = await lockRows('card', 'cards', [cardId], 'UPDATE');
//     ...
//     afterCommit(() => publishInvalidation(boardId));
//     return result;
//   }, { label: 'card.move' });
//
// A deadlock means some path broke the lock order, so it is logged as an error, event
// `transaction.deadlock`; the whole transaction is then retried once, which rechecks every
// business condition (ADR-0002). A failing after-commit callback is logged as
// `transaction.after_commit_failed`.

/** Attempts per call: the first one plus one retry after a deadlock (ADR-0002). */
export const MAX_TRANSACTION_ATTEMPTS = 2;

const DEADLOCK_DETECTED = '40P01';
const DEFAULT_LABEL = 'transaction';

const logger = new Logger('Transaction');

export interface TransactionEvent {
  /** The label passed to runInTransaction. */
  readonly label: string;
  /** 1 for the first attempt, 2 for the retry after a deadlock. */
  readonly attempt: number;
}

export interface LockEvent extends TransactionEvent {
  readonly level: LockLevel;
  readonly table: string;
  /** Deduplicated and sorted: the order in which the rows are locked. */
  readonly ids: readonly string[];
  readonly mode: LockMode;
}

export interface LockedEvent extends LockEvent {
  /** The requested rows that exist and are now locked, in ID order. */
  readonly lockedIds: readonly string[];
}

/**
 * Named hook points inside every transaction, for the test barrier (B0.15). Each hook is
 * awaited, so a hook that waits holds the transaction at that point. No hooks are installed
 * outside tests.
 */
export interface TransactionHooks {
  /** After the lock order check, before the lock statement is sent. */
  beforeLock?(event: LockEvent): void | Promise<void>;
  /** After the lock statement returned: the rows are locked. */
  afterLock?(event: LockedEvent): void | Promise<void>;
  /** After the work finished, still inside the transaction, before COMMIT. */
  beforeCommit?(event: TransactionEvent): void | Promise<void>;
}

let installedHooks: TransactionHooks | undefined;

/** Installs hooks for every transaction in this process; returns a function that restores the previous ones. */
export function setTransactionHooks(hooks: TransactionHooks | undefined): () => void {
  const previous = installedHooks;
  installedHooks = hooks;
  return () => {
    installedHooks = previous;
  };
}

export type AfterCommitCallback = () => void | Promise<void>;

// Function-typed properties, not methods, so callers can destructure { tx, lockRows, afterCommit }.
export interface TransactionContext {
  /** The transaction's client. Lock rows with lockRows, never with ad hoc FOR UPDATE/SHARE. */
  readonly tx: Prisma.TransactionClient;
  /**
   * Locks the rows of `table` with the given IDs, in ascending ID order, FOR UPDATE or
   * FOR SHARE. Throws LockOrderError, before any SQL, if the request breaks the lock order.
   * Returns the IDs of the rows that exist, sorted; a missing row is not an error here.
   */
  readonly lockRows: (
    level: LockLevel,
    table: string,
    ids: readonly string[],
    mode: LockMode,
  ) => Promise<string[]>;
  /** Runs `callback` after COMMIT succeeds; never after a rollback or a failed attempt. */
  readonly afterCommit: (callback: AfterCommitCallback) => void;
}

export interface TransactionOptions {
  /** Names the path in logs and hook events, for example `card.move`. */
  readonly label?: string;
}

function createContext(
  tx: Prisma.TransactionClient,
  event: TransactionEvent,
  callbacks: AfterCommitCallback[],
  isOpen: () => boolean,
): TransactionContext {
  const tracker = new LockOrderTracker();

  const assertOpen = (what: string): void => {
    if (!isOpen()) throw new Error(`${what} called after transaction "${event.label}" ended.`);
  };

  return {
    tx,
    lockRows: async (level, table, ids, mode) => {
      assertOpen('lockRows');
      const admitted = tracker.admit({ level, table, ids, mode });
      if (admitted.ids.length === 0) return [];
      const lockEvent: LockEvent = { ...event, ...admitted };
      await installedHooks?.beforeLock?.(lockEvent);
      // The table name passed the identifier check in lock-order.ts; the IDs are a parameter.
      // ORDER BY puts the lock step above the sort, so PostgreSQL locks the rows in ID order.
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM ${Prisma.raw(`"${admitted.table}"`)}
         WHERE id = ANY(${admitted.ids}::uuid[])
         ORDER BY id
         ${Prisma.raw(admitted.mode === 'UPDATE' ? 'FOR UPDATE' : 'FOR SHARE')}`;
      const lockedIds = rows.map((row) => row.id);
      await installedHooks?.afterLock?.({ ...lockEvent, lockedIds });
      return lockedIds;
    },
    afterCommit: (callback) => {
      assertOpen('afterCommit');
      callbacks.push(callback);
    },
  };
}

/**
 * Whether PostgreSQL aborted the statement as a deadlock victim. Prisma 7 with the pg adapter
 * reports it as P2010 and keeps the SQLSTATE in meta.driverAdapterError.cause.originalCode;
 * Prisma's own code (P2010, or P2034 for any write conflict) does not identify a deadlock.
 */
export function isDeadlock(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 10 && typeof current === 'object' && current !== null; depth += 1) {
    const candidate = current as {
      code?: unknown;
      originalCode?: unknown;
      meta?: { driverAdapterError?: unknown };
      cause?: unknown;
    };
    if (candidate.originalCode === DEADLOCK_DETECTED || candidate.code === DEADLOCK_DETECTED) {
      return true;
    }
    current = candidate.meta?.driverAdapterError ?? candidate.cause;
  }
  return false;
}

async function runAfterCommit(callbacks: AfterCommitCallback[], label: string): Promise<void> {
  for (const callback of callbacks) {
    try {
      await callback();
    } catch (error: unknown) {
      // The transaction is committed; a failing callback must not report it as failed. The
      // error's class only: its text may hold anything.
      const errorType = String(exceptionDetails(error).type);
      logger.error(
        new LogEvent(
          'transaction.after_commit_failed',
          { label, errorType },
          'After-commit callback failed',
        ),
      );
    }
  }
}

/**
 * Runs `work` in an interactive transaction at READ COMMITTED. On a deadlock the attempt is
 * rolled back, logged as an error and run again once; a second deadlock is thrown. Callbacks
 * registered with afterCommit run in order after COMMIT; those of a failed attempt are dropped.
 */
export async function runInTransaction<T>(
  prisma: PrismaClient,
  work: (context: TransactionContext) => Promise<T>,
  options: TransactionOptions = {},
): Promise<T> {
  const label = options.label ?? DEFAULT_LABEL;

  for (let attempt = 1; ; attempt += 1) {
    const event: TransactionEvent = { label, attempt };
    const callbacks: AfterCommitCallback[] = [];
    let open = true;
    let result: T;
    try {
      result = await prisma.$transaction(
        async (tx) => {
          try {
            const value = await work(createContext(tx, event, callbacks, () => open));
            await installedHooks?.beforeCommit?.(event);
            return value;
          } finally {
            open = false;
          }
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
      );
    } catch (error: unknown) {
      if (!isDeadlock(error)) throw error;
      const next = attempt < MAX_TRANSACTION_ATTEMPTS ? 'retrying' : 'giving up';
      // A deadlock means a path broke the lock order: log it as a bug (ADR-0002). Only the
      // label and SQLSTATE are logged; the PostgreSQL detail can name rows and statements.
      logger.error(
        new LogEvent(
          'transaction.deadlock',
          {
            label,
            sqlstate: DEADLOCK_DETECTED,
            attempt,
            maxAttempts: MAX_TRANSACTION_ATTEMPTS,
            next,
          },
          'Deadlock in a transaction: a lock order bug',
        ),
      );
      if (attempt >= MAX_TRANSACTION_ATTEMPTS) throw error;
      continue;
    }
    await runAfterCommit(callbacks, label);
    return result;
  }
}
