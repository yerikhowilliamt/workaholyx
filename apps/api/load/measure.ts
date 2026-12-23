// Measurement of the V-13 load run (System Design §9.2): the latency from a command's answer to the
// first refetch of an observer that shows the change, the changes an observer never saw, and the
// summaries of the database and container samples. Everything here is pure: the driver feeds it
// times and parsed samples, so the rules are tested without a stack.
//
// Method fixed before the run (docs/guide.md, "Load test (V-13)"): one clock (`performance.now()` on one machine, so there is
// no clock alignment error); a change starts when its command's answer is read, which is after
// COMMIT; it ends when an observer's board read completes and shows it (a card version at or above
// the answered one, or a board revision at or above the answered one for a move). The writer is not
// an observer of its own change. A change an observer never sees counts as a failure, never as a
// late delivery.

/** A summary-visible change the driver made and was answered for. */
export interface Change {
  /** The index of the user who made it. */
  readonly writer: number;
  /** `performance.now()` when the answer was read. */
  readonly at: number;
  /** A card command: the card and the version the answer names. */
  readonly cardId?: string;
  readonly version?: number;
  /** A move: the board revision the answer names. */
  readonly boardRevision?: number;
}

/** What one completed board read of one observer showed. */
export interface Observation {
  readonly observer: number;
  readonly at: number;
  readonly boardRevision: number;
  readonly versions: ReadonlyMap<string, number>;
}

function shows(observation: Observation, change: Change): boolean {
  if (change.cardId !== undefined && change.version !== undefined) {
    return (observation.versions.get(change.cardId) ?? -1) >= change.version;
  }
  return observation.boardRevision >= (change.boardRevision ?? Number.POSITIVE_INFINITY);
}

/** Nearest-rank percentile of an ascending list; null for an empty one. */
export function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] ?? null;
}

export interface LatencySummary {
  readonly changes: number;
  /** Deliveries that had to happen: every change times every observer but its writer. */
  readonly eligible: number;
  readonly neverObserved: number;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly maxMs: number | null;
  /** Observed within two seconds, over the eligible deliveries (NFR-01 asks 0.95). */
  readonly withinTwoSecondsRatio: number | null;
}

export class Recorder {
  readonly #observers: readonly number[];
  readonly #changes: Change[] = [];
  readonly #unseen = new Map<number, Set<number>>();
  readonly #last = new Map<number, Observation>();
  readonly #latencies: number[] = [];

  constructor(observers: readonly number[]) {
    this.#observers = observers;
    for (const observer of observers) this.#unseen.set(observer, new Set());
  }

  /**
   * Registers a change at the moment its answer is read. An observer whose last read already shows
   * it saw it before the answer arrived, which is a latency of zero.
   */
  recordChange(change: Change): void {
    const index = this.#changes.push(change) - 1;
    for (const observer of this.#observers) {
      if (observer === change.writer) continue;
      const last = this.#last.get(observer);
      if (last !== undefined && shows(last, change)) {
        this.#latencies.push(0);
      } else {
        this.#unseen.get(observer)?.add(index);
      }
    }
  }

  recordObservation(observation: Observation): void {
    this.#last.set(observation.observer, observation);
    const unseen = this.#unseen.get(observation.observer);
    if (unseen === undefined) return;
    for (const index of unseen) {
      const change = this.#changes[index];
      if (change !== undefined && shows(observation, change)) {
        this.#latencies.push(Math.max(0, observation.at - change.at));
        unseen.delete(index);
      }
    }
  }

  /** The never-observed deliveries of each observer: tells a lost signal from one lost observer. */
  unseenByObserver(): Record<number, number> {
    return Object.fromEntries(
      [...this.#unseen].map(([observer, unseen]) => [observer, unseen.size]),
    );
  }

  summary(): LatencySummary {
    const sorted = [...this.#latencies].sort((a, b) => a - b);
    let neverObserved = 0;
    for (const unseen of this.#unseen.values()) neverObserved += unseen.size;
    const eligible = sorted.length + neverObserved;
    return {
      changes: this.#changes.length,
      eligible,
      neverObserved,
      p50Ms: percentile(sorted, 50),
      p95Ms: percentile(sorted, 95),
      maxMs: sorted.at(-1) ?? null,
      withinTwoSecondsRatio:
        eligible === 0 ? null : sorted.filter((ms) => ms <= 2000).length / eligible,
    };
  }
}

/** The `application_name` of the API's database connections, set in compose.load.yml. */
export const API_APPLICATION = 'workaholyx-api';
/** The `application_name` of the worker's database connections, set in compose.load.yml. */
export const WORKER_APPLICATION = 'workaholyx-worker';

/** What the driver knows about one observer when the run ends. */
export interface ObserverState {
  readonly user: number;
  readonly disconnects: readonly { afterSeconds: number; reason: string }[];
  readonly revoked: number;
  readonly refetchErrors: number;
  readonly dropped: boolean;
  /** A board read was still running when the report was built. */
  readonly refetching: boolean;
}

/**
 * One row per observer: its never-observed count and every cause the driver can see, so a missing
 * delivery can be put down to a lost socket, a revoked room, a failed read, a read that had not
 * finished when the wait ended, or (when none of them applies) a signal the server never sent.
 */
export function observerRows(
  states: readonly ObserverState[],
  unseenByObserver: Readonly<Record<number, number>>,
) {
  return states.map((state) => ({
    user: state.user,
    neverObserved: unseenByObserver[state.user] ?? 0,
    disconnects: state.disconnects,
    subscriptionsRevoked: state.revoked,
    refetchErrors: state.refetchErrors,
    refetchRunningAtEnd: state.refetching,
    droppedOnPurpose: state.dropped,
  }));
}

export interface ConnectionRow {
  readonly application: string;
  readonly state: string;
  readonly waitEventType: string;
  readonly waitEvent: string;
  readonly count: number;
}

/** The output of `psql -At` for `application_name|state|wait_event_type|wait_event|count` rows. */
export function parsePgActivity(text: string): ConnectionRow[] {
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const [application = '', state = '', waitEventType = '', waitEvent = '', count = '0'] =
        line.split('|');
      return { application, state, waitEventType, waitEvent, count: Number(count) };
    });
}

/** One process's database connections over the samples. */
export interface ConnectionUse {
  readonly maxConnections: number;
  /** The most connections that were not idle at once: a query running or a transaction open. */
  readonly maxInUse: number;
}

export interface DbSummary {
  readonly samples: number;
  /** Every client backend except the sampler's own. */
  readonly maxConnections: number;
  readonly maxActive: number;
  readonly api: ConnectionUse & {
    readonly poolMax: number;
    /**
     * Samples in which every connection of the API's pool was in use: a request that arrives then
     * waits for a connection. A saturation proxy for pool wait, not a measured wait time (that
     * needs instrumentation inside the API).
     */
    readonly samplesAtPoolMax: number;
  };
  readonly worker: ConnectionUse;
  /** Samples in which at least one backend waited for a lock (wait event type `Lock`). */
  readonly samplesWithLockWait: number;
  /** The largest number of backends seen in each wait event of the type `Lock` or `LWLock`. */
  readonly maxByWaitEvent: Readonly<Record<string, number>>;
}

export function summarizeDb(
  samples: readonly (readonly ConnectionRow[])[],
  poolMax: number,
): DbSummary {
  const maxByWaitEvent: Record<string, number> = {};
  let maxConnections = 0;
  let maxActive = 0;
  let samplesWithLockWait = 0;
  let samplesAtPoolMax = 0;
  const api = { maxConnections: 0, maxInUse: 0 };
  const worker = { maxConnections: 0, maxInUse: 0 };
  for (const rows of samples) {
    let total = 0;
    let active = 0;
    let lockWait = false;
    const apiNow = { connections: 0, inUse: 0 };
    const workerNow = { connections: 0, inUse: 0 };
    for (const row of rows) {
      total += row.count;
      if (row.state === 'active') active += row.count;
      const mine =
        row.application === API_APPLICATION
          ? apiNow
          : row.application === WORKER_APPLICATION
            ? workerNow
            : null;
      if (mine !== null) {
        mine.connections += row.count;
        if (row.state !== 'idle' && row.state !== '') mine.inUse += row.count;
      }
      if (row.waitEventType === 'Lock') lockWait = true;
      if (row.waitEventType === 'Lock' || row.waitEventType === 'LWLock') {
        const key = `${row.waitEventType}:${row.waitEvent}`;
        maxByWaitEvent[key] = Math.max(maxByWaitEvent[key] ?? 0, row.count);
      }
    }
    maxConnections = Math.max(maxConnections, total);
    maxActive = Math.max(maxActive, active);
    if (lockWait) samplesWithLockWait += 1;
    api.maxConnections = Math.max(api.maxConnections, apiNow.connections);
    api.maxInUse = Math.max(api.maxInUse, apiNow.inUse);
    worker.maxConnections = Math.max(worker.maxConnections, workerNow.connections);
    worker.maxInUse = Math.max(worker.maxInUse, workerNow.inUse);
    if (apiNow.inUse >= poolMax) samplesAtPoolMax += 1;
  }
  return {
    samples: samples.length,
    maxConnections,
    maxActive,
    api: { ...api, poolMax, samplesAtPoolMax },
    worker,
    samplesWithLockWait,
    maxByWaitEvent,
  };
}

/**
 * Transfers (uploads and downloads) in flight at once: V-13 records their concurrency beside the
 * load. `enter` returns the function that ends the transfer; `sample` is called with the other
 * samplers so the report also shows the in-flight count at those moments.
 */
export class Concurrency {
  readonly #now: Record<string, number> = {};
  readonly #max: Record<string, number> = {};
  #maxTotal = 0;
  readonly #atSamples: number[] = [];

  enter(kind: string): () => void {
    this.#now[kind] = (this.#now[kind] ?? 0) + 1;
    this.#max[kind] = Math.max(this.#max[kind] ?? 0, this.#now[kind]);
    this.#maxTotal = Math.max(this.#maxTotal, this.total());
    let left = false;
    return () => {
      if (left) return;
      left = true;
      this.#now[kind] = (this.#now[kind] ?? 1) - 1;
    };
  }

  total(): number {
    return Object.values(this.#now).reduce((sum, count) => sum + count, 0);
  }

  sample(): void {
    this.#atSamples.push(this.total());
  }

  summary() {
    return {
      maxByKind: { ...this.#max },
      maxTotal: this.#maxTotal,
      atSamples: [...this.#atSamples],
    };
  }
}

export interface ContainerStat {
  readonly name: string;
  readonly cpuPercent: number;
  readonly memBytes: number;
  readonly memLimitBytes: number;
}

const UNITS: Record<string, number> = {
  B: 1,
  kB: 1e3,
  KB: 1e3,
  MB: 1e6,
  GB: 1e9,
  KiB: 1024,
  MiB: 1024 ** 2,
  GiB: 1024 ** 3,
};

function bytes(text: string): number {
  const match = /^([0-9.]+)\s*([A-Za-z]+)$/.exec(text.trim());
  return match === null ? Number.NaN : Number(match[1]) * (UNITS[match[2] ?? ''] ?? Number.NaN);
}

/** One JSON object per line, as `docker stats --no-stream --format json` prints. */
export function parseDockerStats(text: string, namePrefix: string): ContainerStat[] {
  const stats: ContainerStat[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const row = JSON.parse(line) as { Name: string; CPUPerc: string; MemUsage: string };
    if (!row.Name.startsWith(namePrefix)) continue;
    const [used = '', limit = ''] = row.MemUsage.split('/');
    stats.push({
      name: row.Name.slice(namePrefix.length),
      cpuPercent: Number.parseFloat(row.CPUPerc),
      memBytes: bytes(used),
      memLimitBytes: bytes(limit),
    });
  }
  return stats;
}

/** Two cores: the t4g.small the stack stands in for (System Design §7.2). */
export const CPU_LIMIT_PERCENT = 200;

/**
 * The services that run on the host: only these count against two cores. MinIO stands in for S3
 * and Mailpit for the mail provider, which are outside the host; they are still listed per container.
 */
export const HOST_SERVICES: ReadonlySet<string> = new Set(['caddy', 'api', 'worker', 'postgres']);

export interface ContainerSummary {
  readonly samples: number;
  readonly perContainer: Readonly<
    Record<string, { maxCpuPercent: number; maxMemBytes: number; memLimitBytes: number }>
  >;
  /** The most CPU the host services (HOST_SERVICES) used together in one sample. */
  readonly maxTotalCpuPercent: number;
  /** Samples whose host services together used more than two cores. */
  readonly samplesAboveTwoCores: number;
}

export function summarizeContainers(
  samples: readonly (readonly ContainerStat[])[],
): ContainerSummary {
  const perContainer: Record<
    string,
    { maxCpuPercent: number; maxMemBytes: number; memLimitBytes: number }
  > = {};
  let maxTotalCpuPercent = 0;
  let samplesAboveTwoCores = 0;
  for (const containers of samples) {
    let total = 0;
    for (const stat of containers) {
      if (HOST_SERVICES.has(stat.name.replace(/-\d+$/, ''))) total += stat.cpuPercent;
      const seen = perContainer[stat.name] ?? {
        maxCpuPercent: 0,
        maxMemBytes: 0,
        memLimitBytes: stat.memLimitBytes,
      };
      seen.maxCpuPercent = Math.max(seen.maxCpuPercent, stat.cpuPercent);
      seen.maxMemBytes = Math.max(seen.maxMemBytes, stat.memBytes);
      perContainer[stat.name] = seen;
    }
    maxTotalCpuPercent = Math.max(maxTotalCpuPercent, total);
    if (total > CPU_LIMIT_PERCENT) samplesAboveTwoCores += 1;
  }
  return { samples: samples.length, perContainer, maxTotalCpuPercent, samplesAboveTwoCores };
}
