// Test support for lock and interleaving tests on real PostgreSQL (System
// Design §9.2): a deferred promise as a controlled dependency between
// transactions, and probes that read lock state from PostgreSQL itself, never
// from timing.
import type { PrismaClient } from '../../database/prisma-client.js';
import { SqlState, sqlState } from '../../database/sql-state.js';

type Queryable = Pick<PrismaClient, '$queryRaw'>;

export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** The PostgreSQL backend PID of the connection `db` runs on. */
export async function backendPid(db: Queryable): Promise<number> {
  const rows = await db.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  const pid = rows[0]?.pid;
  if (pid === undefined) throw new Error('pg_backend_pid() returned no row');
  return pid;
}

/**
 * Resolves once PostgreSQL reports backend `waiterPid` waiting on a lock held
 * by `holderPid` (pg_stat_activity and pg_blocking_pids). Polls until
 * `timeoutMs`; the proof is the catalog state, not the elapsed time.
 */
export async function waitUntilBlocked(
  observer: Queryable,
  waiterPid: number,
  holderPid: number,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await observer.$queryRaw<{ wait_event_type: string | null; blocking: number[] }[]>`
      SELECT wait_event_type, pg_blocking_pids(pid) AS blocking
      FROM pg_stat_activity WHERE pid = ${waiterPid}`;
    const row = rows[0];
    if (row?.wait_event_type === 'Lock' && row.blocking.includes(holderPid)) return;
    if (Date.now() > deadline) {
      throw new Error(`backend ${String(waiterPid)} never waited on ${String(holderPid)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * Whether another transaction could lock the row now in `mode`: tries
 * `FOR UPDATE|SHARE NOWAIT` from `probe`'s own connection and rolls back.
 * `false` means PostgreSQL reported the row as locked (55P03).
 */
export async function canLockRow(
  probe: PrismaClient,
  table: string,
  id: string,
  mode: 'update' | 'share',
): Promise<boolean> {
  try {
    await probe.$transaction(async (t) => {
      await t.$queryRawUnsafe(
        `SELECT id FROM "${table}" WHERE id = $1::uuid FOR ${mode === 'update' ? 'UPDATE' : 'SHARE'} NOWAIT`,
        id,
      );
      throw new ProbeRollback();
    });
  } catch (error) {
    if (error instanceof ProbeRollback) return true;
    if (sqlState(error) === SqlState.lockNotAvailable) return false;
    throw error;
  }
  throw new Error('unreachable: the probe always rolls back');
}

class ProbeRollback extends Error {}

/**
 * Resolves with the PID of a backend that PostgreSQL reports waiting on a lock
 * held by `holderPid` (pg_stat_activity and pg_blocking_pids). For a waiter
 * whose own PID cannot be read because it is already blocked inside a service
 * call. Polls until `timeoutMs`; the proof is the catalog state.
 */
export async function waitForBackendBlockedBy(
  observer: Queryable,
  holderPid: number,
  timeoutMs = 10_000,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await observer.$queryRaw<{ pid: number }[]>`
      SELECT pid FROM pg_stat_activity
      WHERE wait_event_type = 'Lock' AND ${holderPid}::int = ANY (pg_blocking_pids(pid))`;
    const waiter = rows[0];
    if (waiter !== undefined) return waiter.pid;
    if (Date.now() > deadline) {
      throw new Error(`no backend ever waited on ${String(holderPid)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** The lock requests of backend `pid` that pg_locks shows as not granted. */
export async function ungrantedLocks(
  observer: Queryable,
  pid: number,
): Promise<{ locktype: string; relation: string | null }[]> {
  return observer.$queryRaw<{ locktype: string; relation: string | null }[]>`
    SELECT locktype, relation::regclass::text AS relation
    FROM pg_locks WHERE pid = ${pid} AND NOT granted`;
}
