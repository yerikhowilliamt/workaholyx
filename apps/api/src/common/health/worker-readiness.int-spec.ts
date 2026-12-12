// Worker readiness against real PostgreSQL (the integration harness) and the Compose MinIO.
// Failures are injected without stopping Compose: a database that refuses connections while the
// worker runs, and a closed port. The signal is a file, so each test reads it back from disk
// after awaiting an explicit check. Timer behaviour is tested with a stubbed health service and
// fake timers, so no test waits on a real delay.
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { Test, type TestingModule } from '@nestjs/testing';
import { AppConfig, parseEnvironment } from '../config/config.module';
import { CONFIGURED_VALUES } from '../config/configured-values';
import { PrismaService } from '../database/prisma.service';
import { ApiLogger, createJsonLogger, WORKER_SERVICE } from '../logging/logger.module';
import { quoteName, withAdmin } from '../../../test/integration/global-setup';
import { connectTestDatabase, workerKey } from '../../../test/integration/database';
import { WorkerModule } from '../../worker.module';
import { HealthService, type ReadinessReport, type ReadinessStatus } from './health.service';
import {
  DEFAULT_WORKER_READINESS_OPTIONS,
  WORKER_READINESS_OPTIONS,
  WorkerReadiness,
  type WorkerReadinessOptions,
} from './worker-readiness';

// Obviously fake values for the failure scenarios; none is a real credential.
const FAKE_DB_PASSWORD = 'fake-db-password-readiness-test';
const FAKE_S3_KEY_ID = 'fake-s3-key-id-readiness-test';
const FAKE_S3_SECRET = 'fake-s3-secret-readiness-test';

/** Long enough that the timer never fires inside a test that does not drive it. */
const IDLE_INTERVAL_MS = 60_000;

/**
 * A stale modification time: a fixed whole second (2000-01-01T00:00:00Z), so it reads back
 * exactly and no clock is involved. A refresh must move the time past it.
 */
const BACKDATED_S = 946_684_800;
const BACKDATED_MS = BACKDATED_S * 1000;

/** The Docker healthcheck's limit: the file must have been modified less than this ago. */
const HEALTHCHECK_MAX_AGE_MS = 30_000;

/** Text that must never reach a log line. */
let leakTerms: string[] = [];

let databaseName = '';
let databaseUrl = '';
let directory = '';
let filePath = '';
let running: Running | undefined;

/** A real Prisma client that is expected to be unable to connect: skip the startup query. */
class LazyPrisma extends PrismaService {
  override async onModuleInit(): Promise<void> {
    // The connection is only attempted when a check queries.
  }
}

interface StartOptions {
  /** A database URL expected to be unreachable (default: the harness database). */
  readonly unreachableDatabaseUrl?: string;
  /** A storage endpoint (default: the Compose MinIO). Fake credentials go with it. */
  readonly storageEndpoint?: string;
  /** Default: a file in this test's own directory. */
  readonly filePath?: string;
  /** Runs after the module is compiled and before the worker starts. */
  readonly beforeStart?: () => Promise<void>;
}

interface Running {
  readonly readiness: WorkerReadiness;
  readonly transcript: string[];
  stop(): Promise<void>;
}

/** A port nothing listens on: it was free a moment ago. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      resolve();
    }),
  );
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) =>
    server.close(() => {
      resolve();
    }),
  );
  leakTerms.push(`:${String(port)}`);
  return port;
}

/** The real WorkerModule (real checks) with a logger writing to a capture. */
async function start(options: StartOptions = {}): Promise<Running> {
  const transcript: string[] = [];
  const logger = new ApiLogger(
    createJsonLogger(
      {
        write: (line: string) => {
          transcript.push(line);
        },
      },
      WORKER_SERVICE,
    ),
  );
  const storage =
    options.storageEndpoint === undefined
      ? {}
      : {
          S3_ENDPOINT: options.storageEndpoint,
          S3_ACCESS_KEY_ID: FAKE_S3_KEY_ID,
          S3_SECRET_ACCESS_KEY: FAKE_S3_SECRET,
        };
  const config = new AppConfig(
    parseEnvironment({
      ...process.env,
      DATABASE_URL: options.unreachableDatabaseUrl ?? databaseUrl,
      ...storage,
    }),
    CONFIGURED_VALUES,
  );
  const readinessOptions: WorkerReadinessOptions = {
    filePath: options.filePath ?? filePath,
    intervalMs: IDLE_INTERVAL_MS,
    logger,
  };
  const builder = Test.createTestingModule({ imports: [WorkerModule] })
    .overrideProvider(AppConfig)
    .useValue(config)
    .overrideProvider(WORKER_READINESS_OPTIONS)
    .useValue(readinessOptions);
  if (options.unreachableDatabaseUrl !== undefined) {
    builder.overrideProvider(PrismaService).useValue(new LazyPrisma(config));
  }
  const module: TestingModule = await builder.compile();
  await options.beforeStart?.();
  // init() runs the lifecycle hooks, so the first readiness check has finished when it returns.
  await module.init();
  let stopped = false;
  return {
    readiness: module.get(WorkerReadiness),
    transcript,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      await module.close();
      expectNoLeak('log transcript', transcript.join(''));
    },
  };
}

function current(): Running {
  if (running === undefined) throw new Error('No worker is running');
  return running;
}

function expectNoLeak(label: string, text: string): void {
  const found = leakTerms.filter((term) => term !== '' && text.includes(term));
  expect({ label, found }).toEqual({ label, found: [] });
}

/** The file as a reader sees it: its content, or `absent`. */
async function fileState(target: string = filePath): Promise<string> {
  try {
    return await fsp.readFile(target, 'utf8');
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
    throw error;
  }
}

/** The file's modification time, read from disk (fake timers do not change it). */
async function modifiedAt(target: string = filePath): Promise<number> {
  return (await fsp.stat(target)).mtimeMs;
}

/** Makes the file look as if the worker had stopped refreshing it. */
async function backdate(target: string = filePath): Promise<void> {
  await fsp.utimes(target, BACKDATED_S, BACKDATED_S);
  expect(await modifiedAt(target)).toBe(BACKDATED_MS);
}

/** Backdates the file, runs one check and reads the modification time it left. */
async function checkAfterBackdating(
  readiness: WorkerReadiness,
): Promise<{ status: ReadinessStatus; modifiedMs: number }> {
  await backdate();
  const status = await readiness.check();
  return { status, modifiedMs: await modifiedAt() };
}

function logged(transcript: readonly string[], event: string): Record<string, unknown>[] {
  return transcript
    .join('')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.event === event);
}

/** Polls PostgreSQL itself (not a fixed delay) until `done` holds. */
async function waitForDatabase(done: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error('PostgreSQL did not reach the expected state');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function sessionCount(): Promise<number> {
  return withAdmin(async (admin) => {
    const result = await admin.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1',
      [databaseName],
    );
    return result.rows[0]?.n ?? -1;
  });
}

beforeAll(async () => {
  // A database of its own, so the lost-database scenario affects nothing else.
  const db = await connectTestDatabase(`readiness_${workerKey()}`);
  databaseName = db.name;
  databaseUrl = db.url;
  await db.disconnect();

  const source = new URL(process.env.DATABASE_URL ?? 'postgresql://invalid');
  const endpoint = new URL(process.env.S3_ENDPOINT ?? 'http://invalid');
  leakTerms = [
    FAKE_DB_PASSWORD,
    FAKE_S3_KEY_ID,
    FAKE_S3_SECRET,
    source.password,
    process.env.S3_ACCESS_KEY_ID ?? '',
    process.env.S3_SECRET_ACCESS_KEY ?? '',
    databaseName,
    process.env.S3_BUCKET_ATTACHMENTS ?? '',
    '127.0.0.1',
    'localhost',
    'ECONNREFUSED',
    'ECONNRESET',
    "Can't reach",
    'AbortError',
    'TimeoutError',
    'not currently accepting',
    'terminating connection',
    'ENOENT',
    `:${source.port}`,
    `:${endpoint.port}`,
  ];
});

beforeEach(async () => {
  directory = await fsp.mkdtemp(path.join(tmpdir(), 'workaholyx-readiness-'));
  filePath = path.join(directory, 'worker-ready');
  leakTerms.push(directory);
});

afterEach(async () => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  await running?.stop();
  running = undefined;
  await fsp.rm(directory, { recursive: true, force: true });
  leakTerms.pop();
});

describe('the readiness contract', () => {
  it('uses the path a Docker healthcheck reads and a fixed interval', () => {
    expect(DEFAULT_WORKER_READINESS_OPTIONS.filePath).toBe('/tmp/workaholyx-worker-ready');
    expect(DEFAULT_WORKER_READINESS_OPTIONS.intervalMs).toBe(5000);
  });
});

describe('with real PostgreSQL and S3', () => {
  it('writes the readiness file when PostgreSQL and S3 both answer', async () => {
    const write = jest.spyOn(fsp, 'writeFile');
    const rename = jest.spyOn(fsp, 'rename');

    running = await start();
    const { readiness, transcript } = current();

    expect(await fileState()).toBe('ready\n');
    expect(readiness.current()).toBe('ready');
    // A second check changes nothing: no rewrite and no second log line.
    expect(await readiness.check()).toBe('ready');
    expect(await fileState()).toBe('ready\n');
    expect(await fsp.readdir(directory)).toEqual(['worker-ready']);
    // Written next to the target, then renamed into place.
    expect(write).toHaveBeenCalledTimes(1);
    const temporary = write.mock.calls[0]?.[0];
    expect(temporary).not.toBe(filePath);
    expect(rename).toHaveBeenCalledTimes(1);
    expect(rename).toHaveBeenCalledWith(temporary, filePath);
    expect(logged(transcript, 'worker.readiness_changed')).toEqual([
      expect.objectContaining({
        level: 30,
        service: 'workaholyx-worker',
        status: 'ready',
        database: 'up',
        storage: 'up',
      }),
    ]);
  });

  it('removes a file left by a crashed worker and stays not ready when PostgreSQL is unreachable', async () => {
    const port = await closedPort();
    running = await start({
      unreachableDatabaseUrl: `postgresql://readiness-user:${FAKE_DB_PASSWORD}@127.0.0.1:${String(port)}/readiness`,
      beforeStart: async () => {
        await fsp.writeFile(filePath, 'left by a crashed worker\n');
        expect(await fileState()).toBe('left by a crashed worker\n');
      },
    });
    const { readiness, transcript } = current();

    // The first check ran during startup; read the file back after an explicit one too.
    expect(await readiness.check()).toBe('unavailable');
    expect(await fileState()).toBe('absent');
    expect(readiness.current()).toBe('unavailable');
    expect(await fsp.readdir(directory)).toEqual([]);
    expect(logged(transcript, 'worker.readiness_changed')).toEqual([
      expect.objectContaining({ status: 'unavailable', database: 'down', storage: 'up' }),
    ]);
  });

  it('removes the file when PostgreSQL is lost while the worker runs, and writes it again on recovery', async () => {
    running = await start();
    const { readiness, transcript } = current();
    expect(await fileState()).toBe('ready\n');
    // The worker holds its own sessions on this database, so cutting them off is meaningful.
    expect(await sessionCount()).toBeGreaterThan(0);

    await withAdmin(async (admin) => {
      await admin.query(`ALTER DATABASE ${quoteName(databaseName)} WITH ALLOW_CONNECTIONS false`);
    });
    try {
      await withAdmin(async (admin) => {
        await admin.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
          [databaseName],
        );
      });
      await waitForDatabase(async () => (await sessionCount()) === 0);

      expect(await readiness.check()).toBe('unavailable');
      expect(await fileState()).toBe('absent');
      expect(readiness.current()).toBe('unavailable');
    } finally {
      await withAdmin(async (admin) => {
        await admin.query(`ALTER DATABASE ${quoteName(databaseName)} WITH ALLOW_CONNECTIONS true`);
      });
    }

    expect(await readiness.check()).toBe('ready');
    expect(await fileState()).toBe('ready\n');
    expect(
      logged(transcript, 'worker.readiness_changed').map(({ status, database, storage }) => ({
        status,
        database,
        storage,
      })),
    ).toEqual([
      { status: 'ready', database: 'up', storage: 'up' },
      { status: 'unavailable', database: 'down', storage: 'up' },
      { status: 'ready', database: 'up', storage: 'up' },
    ]);
  });

  it('stays ready, as degraded, when only S3 is unreachable', async () => {
    const probes = jest.spyOn(HealthService.prototype, 'readiness');
    const port = await closedPort();
    running = await start({ storageEndpoint: `http://127.0.0.1:${String(port)}` });
    const { readiness, transcript } = current();

    const status = await readiness.check();
    const checks = (
      await Promise.all(probes.mock.results.map(({ value }) => value as Promise<ReadinessReport>))
    ).map(
      ({ checks: { database, storage } }) =>
        `database ${JSON.stringify(database)}, storage ${JSON.stringify(storage)}`,
    );
    // `checks` is on both sides, so only the status is asserted; under full-suite load the
    // database probe can end in TIMEOUT or UNAVAILABLE, and a failure must show which. One line
    // per report keeps every report inside the diff Jest prints.
    expect({ status, checks }).toEqual({ status: 'degraded', checks });
    expect(readiness.current()).toBe('degraded');
    expect(await fileState()).toBe('ready\n');
    expect(logged(transcript, 'worker.readiness_changed')).toEqual([
      expect.objectContaining({ status: 'degraded', database: 'up', storage: 'down' }),
    ]);
  });

  it('removes the file when the worker shuts down', async () => {
    running = await start();
    expect(await fileState()).toBe('ready\n');

    await running.stop();

    expect(await fileState()).toBe('absent');
    expect(await fsp.readdir(directory)).toEqual([]);
  });

  it('keeps running when the file cannot be written, logs a fixed line and writes it once it can', async () => {
    const missing = path.join(directory, 'missing');
    running = await start({ filePath: path.join(missing, 'worker-ready') });
    const { readiness, transcript } = current();

    // The worker started and is ready as far as its checks go; only the signal is missing.
    expect(readiness.current()).toBe('ready');
    expect(logged(transcript, 'worker.readiness_error')).toEqual([
      expect.objectContaining({ level: 50, service: 'workaholyx-worker', operation: 'write' }),
    ]);

    await fsp.mkdir(missing);
    expect(await readiness.check()).toBe('ready');
    expect(await fileState(path.join(missing, 'worker-ready'))).toBe('ready\n');
  });
});

describe('the heartbeat, with real PostgreSQL and S3', () => {
  /** Two checks in a row, each against a file made to look stale, must each refresh it. */
  async function expectTwoRefreshes(
    readiness: WorkerReadiness,
    expected: ReadinessStatus,
  ): Promise<void> {
    const results = [await checkAfterBackdating(readiness), await checkAfterBackdating(readiness)];
    for (const { status, modifiedMs } of results) {
      expect(status).toBe(expected);
      expect(modifiedMs).toBeGreaterThan(BACKDATED_MS);
      // What the healthcheck tests.
      expect(Date.now() - modifiedMs).toBeLessThan(HEALTHCHECK_MAX_AGE_MS);
    }
    expect(await fileState()).toBe('ready\n');
  }

  it('refreshes the modification time on every check while ready', async () => {
    running = await start();
    const { readiness, transcript } = current();

    await expectTwoRefreshes(readiness, 'ready');
    // Nothing is left beside the file, and a refresh logs nothing.
    expect(await fsp.readdir(directory)).toEqual(['worker-ready']);
    expect(logged(transcript, 'worker.readiness_error')).toEqual([]);
  });

  it('refreshes the modification time on every check while degraded', async () => {
    const port = await closedPort();
    running = await start({ storageEndpoint: `http://127.0.0.1:${String(port)}` });
    const { readiness, transcript } = current();

    await expectTwoRefreshes(readiness, 'degraded');
    expect(await fsp.readdir(directory)).toEqual(['worker-ready']);
    expect(logged(transcript, 'worker.readiness_error')).toEqual([]);
  });

  it('writes the file again, without an error line, when it was deleted from outside', async () => {
    running = await start();
    const { readiness, transcript } = current();
    const write = jest.spyOn(fsp, 'writeFile');
    const rename = jest.spyOn(fsp, 'rename');
    await fsp.rm(filePath);

    expect(await readiness.check()).toBe('ready');
    expect(await fileState()).toBe('ready\n');
    // Written in full, next to the target and renamed into place.
    expect(write).toHaveBeenCalledTimes(1);
    const temporary = write.mock.calls[0]?.[0];
    expect(temporary).not.toBe(filePath);
    expect(rename).toHaveBeenCalledWith(temporary, filePath);
    expect(await fsp.readdir(directory)).toEqual(['worker-ready']);
    expect(logged(transcript, 'worker.readiness_error')).toEqual([]);

    // From then on it is refreshed again.
    const { modifiedMs } = await checkAfterBackdating(readiness);
    expect(modifiedMs).toBeGreaterThan(BACKDATED_MS);
  });

  it('logs one write error per check while the file can be neither refreshed nor written', async () => {
    running = await start();
    const { readiness, transcript } = current();
    // Without its directory the refresh fails, and so does the write that replaces it.
    await fsp.rm(directory, { recursive: true });

    expect(await readiness.check()).toBe('ready');
    expect(await readiness.check()).toBe('ready');
    expect(logged(transcript, 'worker.readiness_error')).toEqual([
      expect.objectContaining({ level: 50, service: 'workaholyx-worker', operation: 'write' }),
      expect.objectContaining({ level: 50, service: 'workaholyx-worker', operation: 'write' }),
    ]);

    await fsp.mkdir(directory);
    expect(await readiness.check()).toBe('ready');
    expect(await fileState()).toBe('ready\n');
    expect(logged(transcript, 'worker.readiness_error')).toHaveLength(2);
  });
});

describe('scheduling', () => {
  const INTERVAL_MS = 1000;
  const READY: ReadinessReport = {
    status: 'ready',
    checks: {
      database: { status: 'up' },
      storage: { status: 'up' },
      realtime: { status: 'not_configured' },
    },
  };

  interface Deferred {
    readonly promise: Promise<ReadinessReport>;
    resolve(report: ReadinessReport): void;
  }

  function deferred(): Deferred {
    let resolve: (report: ReadinessReport) => void = () => undefined;
    const promise = new Promise<ReadinessReport>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  function stubbed(readiness: jest.Mock<Promise<ReadinessReport>, []>): WorkerReadiness {
    const options: WorkerReadinessOptions = {
      filePath,
      intervalMs: INTERVAL_MS,
      logger: new ApiLogger(createJsonLogger({ write: () => undefined }, WORKER_SERVICE)),
    };
    return new WorkerReadiness({ readiness } as unknown as HealthService, options);
  }

  beforeEach(() => {
    // Only timers are faked; file operations and promises run for real.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  });

  it('checks again every interval and stops at shutdown', async () => {
    const readiness = jest.fn<Promise<ReadinessReport>, []>().mockResolvedValue(READY);
    const worker = stubbed(readiness);

    await worker.onApplicationBootstrap();
    expect(readiness).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(1);

    await jest.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(readiness).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(readiness).toHaveBeenCalledTimes(3);
    expect(await fileState()).toBe('ready\n');

    await worker.onModuleDestroy();
    expect(jest.getTimerCount()).toBe(0);
    expect(await fileState()).toBe('absent');
    await jest.advanceTimersByTimeAsync(INTERVAL_MS * 10);
    expect(readiness).toHaveBeenCalledTimes(3);
    expect(await fileState()).toBe('absent');
  });

  it('never runs two checks at once', async () => {
    const first = deferred();
    const second = deferred();
    const readiness = jest
      .fn<Promise<ReadinessReport>, []>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const worker = stubbed(readiness);

    // Nothing has been checked yet.
    expect(worker.current()).toBe('unknown');
    const started = worker.onApplicationBootstrap();
    // Explicit calls during the first check share it.
    const shared = [worker.check(), worker.check()];
    await jest.advanceTimersByTimeAsync(INTERVAL_MS * 10);
    expect(readiness).toHaveBeenCalledTimes(1);
    // No timer is pending while a check runs, so nothing can start another.
    expect(jest.getTimerCount()).toBe(0);

    first.resolve(READY);
    await started;
    await Promise.all(shared);
    expect(worker.current()).toBe('ready');
    expect(jest.getTimerCount()).toBe(1);

    // The next check is held too: however much time passes, it is the only one running.
    await jest.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(readiness).toHaveBeenCalledTimes(2);
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(INTERVAL_MS * 10);
    expect(readiness).toHaveBeenCalledTimes(2);

    second.resolve(READY);
    await jest.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(readiness).toHaveBeenCalledTimes(3);

    await worker.onModuleDestroy();
  });

  it('does not bring the file back when a check finishes after shutdown began', async () => {
    const held = deferred();
    const readiness = jest.fn<Promise<ReadinessReport>, []>().mockReturnValueOnce(held.promise);
    const worker = stubbed(readiness);

    const pending = worker.check();
    const stopped = worker.onModuleDestroy();
    held.resolve(READY);
    await Promise.all([pending, stopped]);

    expect(await fileState()).toBe('absent');
    expect(jest.getTimerCount()).toBe(0);
    // A check made after shutdown reports its result but leaves no file.
    readiness.mockResolvedValueOnce(READY);
    expect(await worker.check()).toBe('ready');
    expect(await fileState()).toBe('absent');
  });

  it('removes a file left by a crashed worker before the first check finishes', async () => {
    const held = deferred();
    let called: () => void = () => undefined;
    const firstCall = new Promise<void>((resolve) => {
      called = resolve;
    });
    const readiness = jest.fn<Promise<ReadinessReport>, []>().mockImplementationOnce(() => {
      called();
      return held.promise;
    });
    const worker = stubbed(readiness);
    await fsp.writeFile(filePath, 'left by a crashed worker\n');

    const started = worker.onApplicationBootstrap();
    // The check is only called after the stale file was dealt with, and it has not answered.
    await firstCall;
    expect(await fileState()).toBe('absent');
    expect(worker.current()).toBe('unknown');

    held.resolve(READY);
    await started;
    expect(await fileState()).toBe('ready\n');
    await worker.onModuleDestroy();
  });

  it('refreshes the file at every interval, while ready and while degraded', async () => {
    const DEGRADED: ReadinessReport = {
      status: 'degraded',
      checks: {
        database: { status: 'up' },
        storage: { status: 'down', reason: 'UNAVAILABLE' },
        realtime: { status: 'not_configured' },
      },
    };
    const readiness = jest
      .fn<Promise<ReadinessReport>, []>()
      .mockResolvedValueOnce(READY)
      .mockResolvedValueOnce(READY)
      .mockResolvedValueOnce(DEGRADED)
      .mockResolvedValueOnce(DEGRADED);
    const worker = stubbed(readiness);
    await worker.onApplicationBootstrap();
    expect(await fileState()).toBe('ready\n');

    // Date is faked here, so the test reads time only from the file system: it backdates the
    // file to a fixed past second and expects the timer-driven check to move it forward.
    const rounds = [
      { checks: 2, status: 'ready' },
      { checks: 3, status: 'degraded' },
      { checks: 4, status: 'degraded' },
    ] as const;
    for (const { checks, status } of rounds) {
      await backdate();
      await jest.advanceTimersByTimeAsync(INTERVAL_MS);
      expect(readiness).toHaveBeenCalledTimes(checks);
      expect(worker.current()).toBe(status);
      expect(await modifiedAt()).toBeGreaterThan(BACKDATED_MS);
      expect(await fileState()).toBe('ready\n');
    }

    await worker.onModuleDestroy();
    expect(await fileState()).toBe('absent');
  });
});
