// Test support for the B0.4 spike: SQLSTATE extraction, a deferred promise
// (manual barrier) and a PostgreSQL-backed wait probe.
import type { Client } from './db.js';

interface AdapterCause {
  cause?: { originalCode?: unknown };
}

/**
 * The PostgreSQL SQLSTATE carried by a Prisma 7 error. Two shapes occur:
 * a statement error is a PrismaClientKnownRequestError with
 * `meta.driverAdapterError.cause`, while an error raised at COMMIT (for example
 * a deferred constraint) rejects `$transaction` with the bare
 * DriverAdapterError, whose `cause` holds the code.
 */
export function sqlState(error: unknown): string | undefined {
  const wrapped = (error as { meta?: { driverAdapterError?: AdapterCause } }).meta
    ?.driverAdapterError;
  const code = (wrapped ?? (error as AdapterCause)).cause?.originalCode;
  return typeof code === 'string' ? code : undefined;
}

export async function expectSqlState(promise: Promise<unknown>, expected: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    const actual = sqlState(error);
    if (actual !== expected) {
      throw new Error(`expected SQLSTATE ${expected}, got ${String(actual)}`, { cause: error });
    }
    return;
  }
  throw new Error(`expected SQLSTATE ${expected}, but the operation succeeded`);
}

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

/**
 * Resolves once PostgreSQL reports that backend `waiterPid` is waiting on a
 * lock held by `holderPid` (pg_stat_activity + pg_blocking_pids). This is the
 * proof of waiting; no timing is involved. Rejects after `timeoutMs`.
 */
export async function waitUntilBlocked(
  observer: Client,
  waiterPid: number,
  holderPid: number,
  timeoutMs = 5_000,
): Promise<{ waitEventType: string; blockingPids: number[] }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await observer.$queryRaw<{ wait_event_type: string | null; blocking: number[] }[]>`
      SELECT wait_event_type, pg_blocking_pids(pid) AS blocking
      FROM pg_stat_activity WHERE pid = ${waiterPid}`;
    const row = rows[0];
    if (row?.wait_event_type === 'Lock' && row.blocking.includes(holderPid)) {
      return { waitEventType: row.wait_event_type, blockingPids: row.blocking };
    }
    if (Date.now() > deadline) {
      throw new Error(`backend ${String(waiterPid)} never waited on ${String(holderPid)}`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

export async function backendPid(tx: Pick<Client, '$queryRaw'>): Promise<number> {
  const rows = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  const pid = rows[0]?.pid;
  if (pid === undefined) throw new Error('no backend pid');
  return pid;
}
