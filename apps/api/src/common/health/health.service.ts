import { HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { AppConfig } from '../config/config.module';
import { PrismaService } from '../database/prisma.service';

export const HEALTH_CHECK_TIMEOUTS = Symbol('HEALTH_CHECK_TIMEOUTS');
/** Provided only where the realtime module runs; the worker has none and reports `not_configured`. */
export const REALTIME_CHECK = Symbol('REALTIME_CHECK');

/** What the readiness check needs of the realtime layer's link to Redis. */
export interface RealtimeCheck {
  readonly configured: boolean;
  /** Rejects at once when the link is down. */
  ping(): Promise<void>;
}

export interface HealthCheckTimeouts {
  readonly databaseMs: number;
  readonly storageMs: number;
  readonly realtimeMs: number;
}

// Probe timeouts are not System Design §6.2 values and not environment variables. Only tests
// replace them, through the HEALTH_CHECK_TIMEOUTS provider.
export const DEFAULT_HEALTH_CHECK_TIMEOUTS: HealthCheckTimeouts = Object.freeze({
  databaseMs: 2000,
  storageMs: 2000,
  realtimeMs: 2000,
});

/** Fixed codes only; a caught error's message is never copied into a result. */
export type DownReason = 'TIMEOUT' | 'UNAVAILABLE';

export type CheckResult =
  { readonly status: 'up' } | { readonly status: 'down'; readonly reason: DownReason };

/** Realtime has no dependency to check without `REDIS_URL`. */
export type RealtimeResult = CheckResult | { readonly status: 'not_configured' };

/**
 * `ready`: every dependency answers. `degraded`: only storage or realtime is down, so boards
 * still work but uploads cannot finish or live signals stop crossing processes. `unavailable`:
 * the database is down, so nothing authoritative can be committed.
 */
export type ReadinessStatus = 'ready' | 'degraded' | 'unavailable';

export interface ReadinessReport {
  readonly status: ReadinessStatus;
  readonly checks: {
    readonly database: CheckResult;
    readonly storage: CheckResult;
    readonly realtime: RealtimeResult;
  };
}

type Dependency = keyof ReadinessReport['checks'];

const UP: CheckResult = Object.freeze({ status: 'up' });
const NOT_CONFIGURED: RealtimeResult = Object.freeze({ status: 'not_configured' });

/** Thrown when a call ends at its own deadline; the only error that maps to `TIMEOUT`. */
class DeadlineExceeded extends Error {}

function down(reason: DownReason): CheckResult {
  return Object.freeze({ status: 'down', reason });
}

/**
 * Dependency checks shared by the HTTP probes and, later, the worker. Nothing here depends on
 * HTTP; every result is a plain object with fixed codes.
 */
@Injectable()
export class HealthService {
  /** The underlying call of each dependency while it is unfinished, so probes never stack. */
  private readonly pending = new Map<Dependency, Promise<unknown>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly s3: S3Client,
    private readonly config: AppConfig,
    @Inject(HEALTH_CHECK_TIMEOUTS) private readonly timeouts: HealthCheckTimeouts,
    @Optional() @Inject(REALTIME_CHECK) private readonly realtime?: RealtimeCheck,
  ) {}

  checkDatabase(): Promise<CheckResult> {
    return this.check('database', () => this.prisma.$queryRaw`SELECT 1`, this.timeouts.databaseMs);
  }

  checkStorage(): Promise<CheckResult> {
    const { storageMs } = this.timeouts;
    return this.check(
      'storage',
      () => {
        const deadline = AbortSignal.timeout(storageMs);
        return this.s3
          .send(new HeadBucketCommand({ Bucket: this.config.env.s3.bucket }), {
            abortSignal: deadline,
          })
          .catch((error: unknown) => {
            throw deadline.aborted ? new DeadlineExceeded() : error;
          });
      },
      storageMs,
    );
  }

  checkRealtime(): Promise<RealtimeResult> {
    const { realtime } = this;
    if (!realtime?.configured) return Promise.resolve(NOT_CONFIGURED);
    return this.check('realtime', () => realtime.ping(), this.timeouts.realtimeMs);
  }

  async readiness(): Promise<ReadinessReport> {
    const [database, storage, realtime] = await Promise.all([
      this.checkDatabase(),
      this.checkStorage(),
      this.checkRealtime(),
    ]);
    const status: ReadinessStatus =
      database.status === 'down'
        ? 'unavailable'
        : storage.status === 'down' || realtime.status === 'down'
          ? 'degraded'
          : 'ready';
    return { status, checks: { database, storage, realtime } };
  }

  private async check(
    dependency: Dependency,
    start: () => Promise<unknown>,
    timeoutMs: number,
  ): Promise<CheckResult> {
    // A call that is still unfinished is awaited again instead of starting another one, so a
    // dependency that never answers holds one call (and one pool waiter), not one per probe.
    let call = this.pending.get(dependency);
    if (call === undefined) {
      call = start();
      const clear = (): void => {
        this.pending.delete(dependency);
      };
      call.then(clear, clear);
      this.pending.set(dependency, call);
    }

    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => {
        resolve('timeout');
      }, timeoutMs);
    });
    try {
      const outcome = await Promise.race([call.then(() => 'answered' as const), timedOut]);
      return outcome === 'answered' ? UP : down('TIMEOUT');
    } catch (error: unknown) {
      return down(error instanceof DeadlineExceeded ? 'TIMEOUT' : 'UNAVAILABLE');
    } finally {
      clearTimeout(timer);
    }
  }
}
