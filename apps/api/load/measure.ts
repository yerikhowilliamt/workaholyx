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

export interface ConnectionRow {
  readonly state: string;
  readonly waitEventType: string;
  readonly waitEvent: string;
  readonly count: number;
}

/** The output of `psql -At` for `state|wait_event_type|wait_event|count` rows. */
export function parsePgActivity(text: string): ConnectionRow[] {
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const [state = '', waitEventType = '', waitEvent = '', count = '0'] = line.split('|');
      return { state, waitEventType, waitEvent, count: Number(count) };
    });
}

export interface DbSummary {
  readonly samples: number;
  readonly maxConnections: number;
  readonly maxActive: number;
  /** Samples in which at least one backend waited for a lock (wait event type `Lock`). */
  readonly samplesWithLockWait: number;
  /** The largest number of backends seen in each wait event of the type `Lock` or `LWLock`. */
  readonly maxByWaitEvent: Readonly<Record<string, number>>;
}

export function summarizeDb(samples: readonly (readonly ConnectionRow[])[]): DbSummary {
  const maxByWaitEvent: Record<string, number> = {};
  let maxConnections = 0;
  let maxActive = 0;
  let samplesWithLockWait = 0;
  for (const rows of samples) {
    let total = 0;
    let active = 0;
    let lockWait = false;
    for (const row of rows) {
      total += row.count;
      if (row.state === 'active') active += row.count;
      if (row.waitEventType === 'Lock') lockWait = true;
      if (row.waitEventType === 'Lock' || row.waitEventType === 'LWLock') {
        const key = `${row.waitEventType}:${row.waitEvent}`;
        maxByWaitEvent[key] = Math.max(maxByWaitEvent[key] ?? 0, row.count);
      }
    }
    maxConnections = Math.max(maxConnections, total);
    maxActive = Math.max(maxActive, active);
    if (lockWait) samplesWithLockWait += 1;
  }
  return {
    samples: samples.length,
    maxConnections,
    maxActive,
    samplesWithLockWait,
    maxByWaitEvent,
  };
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

export interface ContainerSummary {
  readonly samples: number;
  readonly perContainer: Readonly<
    Record<string, { maxCpuPercent: number; maxMemBytes: number; memLimitBytes: number }>
  >;
  readonly maxTotalCpuPercent: number;
  /** Samples whose containers together used more than two cores. */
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
      total += stat.cpuPercent;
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
