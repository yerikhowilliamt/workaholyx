import { Inject, Injectable, Logger } from '@nestjs/common';

import type { DependencyProbe } from './dependency-probes.js';
import { type DependencyResult, evaluateReadiness, type ReadinessReport } from './readiness.js';

/** Injection token for the `DependencyProbe[]` this process reports on. */
export const DEPENDENCY_PROBES = Symbol('DEPENDENCY_PROBES');

/** Injection token for `HealthOptions`. */
export const HEALTH_OPTIONS = Symbol('HEALTH_OPTIONS');

export interface HealthOptions {
  /**
   * How long one dependency may take before it counts as down. Not a System
   * Design §6.2 value: an operational setting of the probe.
   */
  readonly probeTimeoutMs: number;
}

export const DEFAULT_HEALTH_OPTIONS: HealthOptions = { probeTimeoutMs: 2_000 };

class ProbeTimeoutError extends Error {
  constructor() {
    super('probe timed out');
    this.name = 'ProbeTimeoutError';
  }
}

/**
 * Runs every dependency probe in parallel, each bounded by the timeout.
 * Concurrent callers share the probe already in flight, so an unauthenticated
 * endpoint cannot multiply the load on PostgreSQL or S3.
 */
@Injectable()
export class ReadinessService {
  private readonly logger = new Logger(ReadinessService.name);
  private inFlight: Promise<ReadinessReport> | undefined;

  constructor(
    @Inject(DEPENDENCY_PROBES) private readonly probes: readonly DependencyProbe[],
    @Inject(HEALTH_OPTIONS) private readonly options: HealthOptions,
  ) {}

  check(): Promise<ReadinessReport> {
    this.inFlight ??= this.runAll().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async runAll(): Promise<ReadinessReport> {
    const results = await Promise.all(this.probes.map((probe) => this.run(probe)));
    return evaluateReadiness(results);
  }

  private async run(probe: DependencyProbe): Promise<DependencyResult> {
    const startedAt = performance.now();
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new ProbeTimeoutError());
      }, this.options.probeTimeoutMs);
    });
    try {
      await Promise.race([probe.check(controller.signal), timeout]);
      return { name: probe.name, severity: probe.severity, state: 'up' };
    } catch (error) {
      // Only the error's name and code: a driver message can quote a host or a value.
      this.logger.warn(
        {
          dependency: probe.name,
          severity: probe.severity,
          errorName: error instanceof Error ? error.name : 'Unknown',
          errorCode: errorCodeOf(error),
          durationMs: Math.round(performance.now() - startedAt),
        },
        'Dependency check failed',
      );
      return { name: probe.name, severity: probe.severity, state: 'down' };
    } finally {
      clearTimeout(timer);
      // A probe still running after a timeout must stop, and its late rejection
      // must not become an unhandled rejection.
      controller.abort();
    }
  }
}

function errorCodeOf(error: unknown): string | number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const { code, $metadata } = error as {
    code?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  if (typeof code === 'string' || typeof code === 'number') return code;
  const status = $metadata?.httpStatusCode;
  return typeof status === 'number' ? status : undefined;
}
