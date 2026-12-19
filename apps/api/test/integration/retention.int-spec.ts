// The worker's maintenance tick and the retention deletes of ERD §5.5 on real PostgreSQL.
//
// Every age is set by SQL in database time (now() minus an interval), never by a faked clock; a
// receipt's ID time comes from the application's UUIDv7 generator with a shifted clock, at least
// five minutes away from each boundary. The tick's waits go through an injected `delay` the test
// fires, and "one worker at a time" is held with the test barrier and read from pg_locks.
import { randomBytes, randomFillSync } from 'node:crypto';
import fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Test } from '@nestjs/testing';
import { AppConfig, parseEnvironment } from '../../src/common/config/config.module';
import { CONFIGURED_VALUES } from '../../src/common/config/configured-values';
import { WORKER_READINESS_OPTIONS } from '../../src/common/health/worker-readiness';
import { createUuidV7Generator, uuidv7 } from '../../src/common/ids/uuidv7';
import {
  ApiLogger,
  createJsonLogger,
  WORKER_SERVICE,
} from '../../src/common/logging/logger.module';
import type { PrismaClient } from '../../src/generated/prisma/client';
import { JOB_RUNNER_DEFAULTS, JOB_RUNNER_OPTIONS } from '../../src/modules/jobs/job-runner';
import {
  MAINTENANCE_LOCK_KEY,
  MAINTENANCE_TICK_DEFAULTS,
  MAINTENANCE_TICK_OPTIONS,
  MaintenanceTick,
  type MaintenanceTickOptions,
} from '../../src/modules/retention/maintenance-tick';
import { WorkerModule } from '../../src/worker.module';
import { installBarrier, type Barrier } from '../support/barrier';
import {
  insertInvitation,
  insertMembershipEvent,
  insertOrganizationMembership,
  insertUser,
  insertWorkspaceMembership,
} from '../support/fixtures';
import { openSchemaSession, type SchemaSession } from '../support/schema';
import { connectTestDatabase, type TestDatabase } from './database';

jest.setTimeout(30_000);

const HOUR_MS = 60 * 60 * 1000;
/** Text of a thrown error: it must never reach a log line. */
const ERROR_TEXT = 'fake-error-text-that-must-not-leak';

let db: TestDatabase;
let prisma: PrismaClient;
let schema: SchemaSession;
let config: AppConfig;
let barrier: Barrier | undefined;
const cleanups: (() => Promise<void>)[] = [];

beforeAll(async () => {
  db = await connectTestDatabase();
  prisma = db.prisma;
  schema = await openSchemaSession(db);
  config = new AppConfig(
    parseEnvironment({ ...process.env, DATABASE_URL: db.url }),
    CONFIGURED_VALUES,
  );
});

afterAll(async () => {
  await schema.close();
  await db.disconnect();
});

beforeEach(async () => {
  await db.reset();
});

afterEach(async () => {
  barrier?.restore();
  barrier = undefined;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type LogLine = Record<string, unknown>;

/** A JSON logger whose lines the test reads; `logged` resolves once `count` lines of `event` exist. */
function capture(): {
  logger: ApiLogger;
  text: () => string;
  events: (event: string) => LogLine[];
  logged: (event: string, count?: number) => Promise<void>;
} {
  const raw: string[] = [];
  const waiters: (() => void)[] = [];
  const logger = new ApiLogger(
    createJsonLogger(
      {
        write: (line: string) => {
          raw.push(line);
          waiters.splice(0).forEach((wake) => {
            wake();
          });
        },
      },
      WORKER_SERVICE,
    ),
  );
  const events = (event: string): LogLine[] =>
    raw.map((line) => JSON.parse(line) as LogLine).filter((line) => line.event === event);
  const logged = async (event: string, count = 1): Promise<void> => {
    while (events(event).length < count) {
      const { promise, resolve } = Promise.withResolvers<undefined>();
      waiters.push(() => {
        resolve(undefined);
      });
      await promise;
    }
  };
  return { logger, text: () => raw.join(''), events, logged };
}

/** The tick's `delay`, in the test's hands: a wait ends when the test fires it. */
class Delays {
  private readonly open: { resolve: () => void }[] = [];
  private readonly waiters: (() => void)[] = [];
  requests = 0;

  readonly delay: MaintenanceTickOptions['delay'] = (_ms, signal) => {
    if (signal.aborted) return Promise.reject(new Error('aborted'));
    const { promise, resolve, reject } = Promise.withResolvers<undefined>();
    signal.addEventListener('abort', () => {
      reject(new Error('aborted'));
    });
    this.open.push({
      resolve: () => {
        resolve(undefined);
      },
    });
    this.requests += 1;
    this.waiters.splice(0).forEach((wake) => {
      wake();
    });
    return promise.then(() => undefined);
  };

  /** Resolves once the tick asked for its `count`th wait. */
  async requested(count = 1): Promise<void> {
    while (this.requests < count) {
      const { promise, resolve } = Promise.withResolvers<undefined>();
      this.waiters.push(() => {
        resolve(undefined);
      });
      await promise;
    }
  }

  fire(): void {
    const next = this.open.shift();
    if (next === undefined) throw new Error('No open wait.');
    next.resolve();
  }
}

function createTick(
  options: Partial<MaintenanceTickOptions> = {},
  client: PrismaClient = prisma,
): { tick: MaintenanceTick; log: ReturnType<typeof capture>; delays: Delays } {
  const log = capture();
  const delays = new Delays();
  const tick = new MaintenanceTick(client, config, {
    ...MAINTENANCE_TICK_DEFAULTS,
    logger: log.logger,
    delay: delays.delay,
    ...options,
  });
  return { tick, log, delays };
}

/** A UUIDv7 whose embedded time is `offsetMs` from now. */
const idIssued = (offsetMs: number): string =>
  createUuidV7Generator({
    now: () => Date.now() + offsetMs,
    randomBytes: (target) => {
      randomFillSync(target);
    },
  })();

/** Which of `ids` are still rows of `table`. */
async function remaining(table: string, ids: string[]): Promise<string[]> {
  const { rows } = await schema.client.query<{ id: string }>(
    `SELECT id FROM ${table} WHERE id = ANY($1::uuid[]) ORDER BY id`,
    [ids],
  );
  return rows.map((row) => row.id);
}

async function insertReceipt(
  actorUserId: string,
  idOffsetMs: number,
  registeredDaysAgo: number,
  tombstone = false,
): Promise<string> {
  const id = idIssued(idOffsetMs);
  await schema.client.query(
    `INSERT INTO operation_receipts (id, actor_user_id, command_type, payload_hash, status,
       outcome_code, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, now() - $7::integer * interval '1 day')`,
    [
      ...(tombstone
        ? [id, actorUserId, 'operation.reconcile', Buffer.alloc(0), 'NOT_APPLIED', 'NOT_APPLIED']
        : [id, actorUserId, 'card.move', randomBytes(32), 'APPLIED', 'OK']),
      registeredDaysAgo,
    ],
  );
  return id;
}

/** Times in days relative to now (negative: in the past); null leaves the column NULL. */
async function insertSession(
  userId: string,
  times: { revoked?: number; expires?: number; lastSeen?: number },
): Promise<string> {
  const id = uuidv7();
  await schema.client.query(
    `INSERT INTO sessions (id, user_id, token_verifier, expires_at, last_seen_at, revoked_at)
     VALUES ($1, $2, $3, now() + $4::integer * interval '1 day',
             now() + $5::integer * interval '1 day',
             now() + $6::integer * interval '1 day')`,
    [id, userId, randomBytes(32), times.expires ?? 1, times.lastSeen ?? 0, times.revoked ?? null],
  );
  return id;
}

/** `count` sessions revoked 31 days ago, inserted one after another on the one connection. */
async function revokedSessions(userId: string, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) ids.push(await insertSession(userId, { revoked: -31 }));
  return ids;
}

async function insertAuthToken(
  userId: string,
  times: { consumed?: number; expires?: number },
): Promise<string> {
  const id = uuidv7();
  await schema.client.query(
    `INSERT INTO auth_tokens (id, user_id, purpose, token_verifier, token_key_version, expires_at,
       consumed_at)
     VALUES ($1, $2, 'PASSWORD_RESET', $3, 1, now() + $4::integer * interval '1 day',
             now() + $5::integer * interval '1 day')`,
    [id, userId, randomBytes(32), times.expires ?? 1, times.consumed ?? null],
  );
  return id;
}

async function insertJob(
  status: string,
  completedDaysAgo: number,
  createdDaysAgo = completedDaysAgo,
): Promise<string> {
  const id = uuidv7();
  await schema.client.query(
    `INSERT INTO jobs (id, type, payload, status, idempotency_key, run_after, max_attempts,
       completed_at, created_at)
     VALUES ($1, 'SEND_EMAIL', '{}', $2::job_status, $3, now(), 3,
             now() - $4::integer * interval '1 day', now() - $5::integer * interval '1 day')`,
    [id, status, `test:${id}`, completedDaysAgo, createdDaysAgo],
  );
  return id;
}

describe('retention deletes (ERD §5.5)', () => {
  let userId: string;

  beforeEach(async () => {
    userId = await insertUser(schema.client);
  });

  it('deletes a receipt registered over seven days ago whose ID time is over 25 hours old', async () => {
    const old = await insertReceipt(userId, -26 * HOUR_MS, 8);
    const { tick } = createTick();

    await expect(tick.runRound()).resolves.toEqual({
      receipts: 1,
      sessions: 0,
      authTokens: 0,
      jobs: 0,
    });
    expect(await remaining('operation_receipts', [old])).toEqual([]);
  });

  it('keeps a receipt whose ID time lies within the last 24 hours', async () => {
    const recentId = await insertReceipt(userId, -23 * HOUR_MS, 8);
    await createTick().tick.runRound();
    expect(await remaining('operation_receipts', [recentId])).toEqual([recentId]);
  });

  it('keeps a receipt whose ID time lies in the future', async () => {
    const futureId = await insertReceipt(userId, 48 * HOUR_MS, 8);
    await createTick().tick.runRound();
    expect(await remaining('operation_receipts', [futureId])).toEqual([futureId]);
  });

  it('keeps a receipt until its ID time is 25 hours old: the one-hour replay margin', async () => {
    // A command whose ID passed the 24-hour check just before can still be waiting for its locks.
    const FIVE_MINUTES_MS = 5 * 60 * 1000;
    const inMargin = await insertReceipt(userId, -(25 * HOUR_MS - FIVE_MINUTES_MS), 8, true);
    const pastMargin = await insertReceipt(userId, -(25 * HOUR_MS + FIVE_MINUTES_MS), 8, true);
    await createTick().tick.runRound();
    expect(await remaining('operation_receipts', [inMargin, pastMargin])).toEqual([inMargin]);
  });

  it('keeps a receipt registered under seven days ago', async () => {
    const young = await insertReceipt(userId, -26 * HOUR_MS, 6);
    await createTick().tick.runRound();
    expect(await remaining('operation_receipts', [young])).toEqual([young]);
  });

  it('applies the same rule to a NOT_APPLIED tombstone', async () => {
    const expired = await insertReceipt(userId, -26 * HOUR_MS, 8, true);
    const future = await insertReceipt(userId, 48 * HOUR_MS, 8, true);
    await createTick().tick.runRound();
    expect(await remaining('operation_receipts', [expired, future])).toEqual([future]);
  });

  it('deletes sessions 30 days after revocation, absolute expiry or idle expiry, whichever is first', async () => {
    // Idle expiry is seven days after lastSeenAt, so lastSeenAt 38 days ago ended it 31 days ago.
    const gone = [
      await insertSession(userId, { revoked: -31 }),
      // Revoked after it had expired: the earlier expiry decides (a password change or reset revokes expired sessions too).
      await insertSession(userId, { expires: -31, revoked: -5 }),
      await insertSession(userId, { expires: -31 }),
      await insertSession(userId, { lastSeen: -38 }),
    ];
    const kept = [
      await insertSession(userId, { revoked: -29 }),
      await insertSession(userId, { expires: -29 }),
      await insertSession(userId, { lastSeen: -36 }),
    ];
    await createTick().tick.runRound();
    expect(await remaining('sessions', [...gone, ...kept])).toEqual([...kept].sort());
  });

  it('deletes auth tokens 30 days after consumption or expiry', async () => {
    const gone = [
      await insertAuthToken(userId, { consumed: -31 }),
      await insertAuthToken(userId, { expires: -31 }),
    ];
    const kept = [
      await insertAuthToken(userId, { consumed: -29 }),
      await insertAuthToken(userId, { expires: -29 }),
    ];
    await createTick().tick.runRound();
    expect(await remaining('auth_tokens', [...gone, ...kept])).toEqual([...kept].sort());
  });

  it('deletes succeeded jobs after seven days and keeps every other status', async () => {
    const gone = await insertJob('SUCCEEDED', 8);
    const kept = [
      await insertJob('SUCCEEDED', 6),
      // The seven days run from completion, not from creation.
      await insertJob('SUCCEEDED', 6, 30),
      await insertJob('DEAD', 30),
      await insertJob('PENDING', 30),
      await insertJob('RUNNING', 30),
      await insertJob('FAILED_RETRYABLE', 30),
    ];
    await createTick().tick.runRound();
    expect(await remaining('jobs', [gone, ...kept])).toEqual([...kept].sort());
  });

  it('never deletes invitations, memberships or membership events', async () => {
    const long = new Date(Date.now() - 400 * 24 * HOUR_MS);
    const invitation = await insertInvitation(schema.client, {
      status: 'EXPIRED',
      expiresAt: long,
    });
    const organizationEpisode = await insertOrganizationMembership(schema.client, {
      status: 'ENDED',
      endReason: 'LEFT',
      joinedAt: long,
      endedAt: long,
    });
    const workspaceEpisode = await insertWorkspaceMembership(schema.client, { joinedAt: long });
    const event = await insertMembershipEvent(schema.client, { occurredAt: long });
    await schema.client.query(`UPDATE invitations SET created_at = $1 WHERE id = $2`, [
      long,
      invitation,
    ]);
    const count = async (): Promise<number[]> => {
      const counts: number[] = [];
      for (const table of [
        'invitations',
        'organization_memberships',
        'workspace_memberships',
        'membership_events',
      ]) {
        const { rows } = await schema.client.query<{ n: number }>(
          `SELECT count(*)::integer AS n FROM ${table}`,
        );
        counts.push(rows[0]?.n ?? -1);
      }
      return counts;
    };
    const before = await count();

    await createTick().tick.runRound();

    expect(await count()).toEqual(before);
    expect(await remaining('invitations', [invitation])).toEqual([invitation]);
    expect(await remaining('organization_memberships', [organizationEpisode])).toEqual([
      organizationEpisode,
    ]);
    expect(await remaining('workspace_memberships', [workspaceEpisode])).toEqual([
      workspaceEpisode,
    ]);
    expect(await remaining('membership_events', [event])).toEqual([event]);
  });

  it('deletes more rows than one batch across batches and logs counts only', async () => {
    const sessions = await revokedSessions(userId, 5);
    const { tick, log } = createTick({ batchSize: 2 });

    await tick.runRound();

    expect(await remaining('sessions', sessions)).toEqual([]);
    const [line, ...more] = log.events('retention.swept');
    expect(more).toEqual([]);
    const { level, time, pid, service, msg, ...fields } = line ?? {};
    expect({ level, service, msg }).toEqual({
      level: 30,
      service: WORKER_SERVICE,
      msg: 'Retention sweep finished',
    });
    expect([typeof time, typeof pid]).toEqual(['string', 'number']);
    expect(fields).toEqual({
      event: 'retention.swept',
      receipts: 0,
      sessions: 5,
      authTokens: 0,
      jobs: 0,
    });
  });
});

describe('the maintenance tick', () => {
  /** The holders of the round's advisory lock, read from pg_locks. */
  async function lockHolders(): Promise<number[]> {
    const { rows } = await schema.client.query<{ pid: number }>(
      `SELECT pid FROM pg_locks
        WHERE locktype = 'advisory' AND classid = 0 AND objid = $1 AND objsubid = 1 AND granted
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
      [MAINTENANCE_LOCK_KEY],
    );
    return rows.map((row) => row.pid);
  }

  it('lets one worker run a round while another skips it', async () => {
    const userId = await insertUser(schema.client);
    const receipt = await insertReceipt(userId, -26 * HOUR_MS, 8);
    const a = createTick();
    const b = createTick();
    barrier = installBarrier();
    const aInside = barrier.checkpoint('A deletes receipts', 'beforeCommit', {
      label: 'retention.receipts',
    });

    const aRound = a.tick.runRound();
    await aInside.reached;
    const holders = await lockHolders();
    expect(holders).toHaveLength(1);
    const { rows } = await schema.client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    expect(holders).not.toContain(rows[0]?.pid);

    await expect(b.tick.runRound()).resolves.toBe('skipped');
    expect(b.log.events('retention.swept')).toEqual([]);

    aInside.release();
    await expect(aRound).resolves.toMatchObject({ receipts: 1 });
    expect(await remaining('operation_receipts', [receipt])).toEqual([]);
    expect(await lockHolders()).toEqual([]);
  });

  it('starts no round after the worker stops, and a running round stops between batches', async () => {
    const userId = await insertUser(schema.client);
    const sessions = await revokedSessions(userId, 5);
    const { tick, log, delays } = createTick({ batchSize: 2 });
    tick.onApplicationBootstrap();
    await delays.requested(1);

    // A round already inside its first batch when the stop arrives.
    barrier = installBarrier();
    const firstBatch = barrier.checkpoint('first session batch', 'beforeCommit', {
      label: 'retention.sessions',
    });
    const round = tick.runRound();
    await firstBatch.reached;
    const closing = tick.onModuleDestroy();
    firstBatch.release();
    await closing;

    await expect(round).resolves.toEqual({ receipts: 0, sessions: 2, authTokens: 0, jobs: 0 });
    expect(await remaining('sessions', sessions)).toHaveLength(3);
    // The interval wait ended with the stop; no other round started.
    expect(delays.requests).toBe(1);
    expect(log.events('retention.swept')).toHaveLength(1);
  });

  it('still logs the counts when the holder transaction fails after the sweep', async () => {
    const userId = await insertUser(schema.client);
    const session = await insertSession(userId, { revoked: -31 });
    // The holder is the only transaction given a time limit; it fails as a timed-out holder would.
    const holderFails = new Proxy(prisma, {
      get(target, key) {
        if (key === '$transaction') {
          return async (work: never, options?: { timeout?: number }) => {
            const result: unknown = await target.$transaction(work, options);
            if (options?.timeout !== undefined) throw new Error(ERROR_TEXT);
            return result;
          };
        }
        const value: unknown = Reflect.get(target, key);
        return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
      },
    });
    const { tick, log } = createTick({}, holderFails);

    await expect(tick.runRound()).resolves.toBe('failed');

    expect(await remaining('sessions', [session])).toEqual([]);
    expect(log.events('retention.swept')).toMatchObject([{ sessions: 1 }]);
    expect(log.events('retention.failed')).toMatchObject([{ errorType: 'Error' }]);
    expect(log.text()).not.toContain(ERROR_TEXT);
  });

  it('logs a failed round and runs the next one', async () => {
    const failing = {
      $transaction: () => Promise.reject(new Error(ERROR_TEXT)),
    } as unknown as PrismaClient;
    const { tick, log, delays } = createTick({}, failing);
    tick.onApplicationBootstrap();
    cleanups.push(() => tick.onModuleDestroy());

    await delays.requested(1);
    delays.fire();
    await log.logged('retention.failed');
    await delays.requested(2);
    delays.fire();
    await log.logged('retention.failed', 2);

    expect(log.events('retention.failed')[0]).toMatchObject({ level: 50, errorType: 'Error' });
    expect(log.text()).not.toContain(ERROR_TEXT);
  });

  it('runs the tick in the worker', async () => {
    const directory = await fsp.mkdtemp(path.join(tmpdir(), 'workaholyx-retention-'));
    cleanups.push(() => fsp.rm(directory, { recursive: true, force: true }));
    const log = capture();
    const delays = new Delays();
    const runnerDelays = new Delays();
    const module = await Test.createTestingModule({ imports: [WorkerModule] })
      .overrideProvider(AppConfig)
      .useValue(config)
      .overrideProvider(WORKER_READINESS_OPTIONS)
      .useValue({ filePath: path.join(directory, 'ready'), intervalMs: 60_000, logger: log.logger })
      .overrideProvider(JOB_RUNNER_OPTIONS)
      .useValue({ ...JOB_RUNNER_DEFAULTS, logger: log.logger, delay: runnerDelays.delay })
      .overrideProvider(MAINTENANCE_TICK_OPTIONS)
      .useValue({ ...MAINTENANCE_TICK_DEFAULTS, logger: log.logger, delay: delays.delay })
      .compile();
    cleanups.push(() => module.close());
    await module.init();
    expect(module.get(MaintenanceTick)).toBeInstanceOf(MaintenanceTick);

    const userId = await insertUser(schema.client);
    const session = await insertSession(userId, { expires: -31 });
    await delays.requested(1);
    delays.fire();
    await log.logged('retention.swept');

    expect(log.events('retention.swept')).toMatchObject([{ sessions: 1 }]);
    expect(await remaining('sessions', [session])).toEqual([]);
    await delays.requested(2);
    expect(MAINTENANCE_TICK_DEFAULTS).toMatchObject({ intervalMs: 300_000, batchSize: 1_000 });
  });
});
