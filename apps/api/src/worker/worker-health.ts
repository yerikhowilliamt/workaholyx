// Pure helpers for the worker readiness file. No Nest import, so the
// container healthcheck (../worker-healthcheck.ts) starts fast.
import { readFile } from 'node:fs/promises';

import type { ReadinessReport, ReadinessStatus } from '../health/readiness.js';

/** How often the worker re-checks its dependencies and rewrites the file. */
export const WORKER_READINESS_INTERVAL_MS = 15_000;

/** A file older than this is stale: the worker is stuck or gone (three missed intervals). */
export const WORKER_READINESS_STALE_MS = 3 * WORKER_READINESS_INTERVAL_MS;

/** The content of the worker readiness file. */
export interface WorkerReadinessFile extends ReadinessReport {
  /** ISO time of the check that produced this file. */
  readonly checkedAt: string;
}

/**
 * Decides whether a worker readiness file means "healthy" for a container
 * healthcheck: `ready` or `degraded` (as for the API, only a required
 * dependency down fails) and fresh. Anything unreadable or malformed is not
 * healthy.
 */
export function isWorkerHealthy(
  content: string,
  now: number,
  staleAfterMs: number = WORKER_READINESS_STALE_MS,
): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return false;
  }
  if (typeof parsed !== 'object' || parsed === null) return false;
  const { status, checkedAt } = parsed as { status?: unknown; checkedAt?: unknown };
  const healthy: readonly unknown[] = ['ready', 'degraded'] satisfies ReadinessStatus[];
  if (!healthy.includes(status) || typeof checkedAt !== 'string') return false;
  const checkedAtMs = Date.parse(checkedAt);
  // A time in the future (a clock jump) is not fresh either.
  return Number.isFinite(checkedAtMs) && checkedAtMs <= now && now - checkedAtMs <= staleAfterMs;
}

export async function readWorkerHealth(file: string, now: number = Date.now()): Promise<boolean> {
  try {
    return isWorkerHealthy(await readFile(file, 'utf8'), now);
  } catch {
    return false;
  }
}
