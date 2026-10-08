// Health probes against real PostgreSQL (the integration harness) and the Compose MinIO.
// Failures are injected without stopping Compose: a database that refuses connections while
// the app runs, a closed port, and a TCP server that accepts a connection and never answers.
import { createServer, type Server as NetServer, type Socket } from 'node:net';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { errorEnvelopeSchema, successEnvelopeSchema } from '@workaholyx/contracts';
import request, { type Response } from 'supertest';
import { z } from 'zod';
import { AppModule } from '../../src/app.module';
import { AppConfig, parseEnvironment } from '../../src/common/config/config.module';
import { CONFIGURED_VALUES } from '../../src/common/config/configured-values';
import { PrismaService } from '../../src/common/database/prisma.service';
import {
  DEFAULT_HEALTH_CHECK_TIMEOUTS,
  HEALTH_CHECK_TIMEOUTS,
  type HealthCheckTimeouts,
} from '../../src/common/health/health.service';
import { ApiLogger, createJsonLogger } from '../../src/common/logging/logger.module';
import { registerRequestId } from '../../src/common/middleware/request-id.middleware';
import { quoteName, withAdmin } from './global-setup';
import { connectTestDatabase, workerKey } from './database';

// Obviously fake values for the failure scenarios; none is a real credential.
const FAKE_DB_PASSWORD = 'fake-db-password-health-test';
const FAKE_S3_KEY_ID = 'fake-s3-key-id-health-test';
const FAKE_S3_SECRET = 'fake-s3-secret-health-test';

/** Short deadlines, only for the scenarios that wait for one to pass. */
const SHORT_TIMEOUTS: HealthCheckTimeouts = { databaseMs: 300, storageMs: 300 };

const checkSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('up') }),
  z.strictObject({ status: z.literal('down'), reason: z.enum(['TIMEOUT', 'UNAVAILABLE']) }),
]);
const liveSchema = z.strictObject({ status: z.literal('up') });
const readySchema = z.strictObject({
  status: z.enum(['ready', 'degraded', 'unavailable']),
  checks: z.strictObject({ database: checkSchema, storage: checkSchema }),
});

/** Text that must never reach a response, a header or a log line. */
let leakTerms: string[] = [];
/** Ports and the database user only make sense to look for in a response. */
let responseOnlyTerms: string[] = [];

interface Silent {
  readonly port: number;
  /** Connections accepted so far. */
  connections(): number;
  waitForConnections(count: number): Promise<void>;
  close(): Promise<void>;
}

/** A TCP server that accepts connections and never writes, so a client can only time out. */
async function silentServer(): Promise<Silent> {
  const sockets = new Set<Socket>();
  const waiters: { count: number; resolve: () => void }[] = [];
  let accepted = 0;
  const server: NetServer = createServer((socket) => {
    accepted += 1;
    sockets.add(socket);
    socket.on('error', () => {
      sockets.delete(socket);
    });
    socket.on('close', () => {
      sockets.delete(socket);
    });
    for (const waiter of waiters.filter((entry) => accepted >= entry.count)) waiter.resolve();
  });
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      resolve();
    }),
  );
  const port = (server.address() as { port: number }).port;
  responseOnlyTerms.push(`:${String(port)}`);
  return {
    port,
    connections: () => accepted,
    waitForConnections: (count) =>
      accepted >= count
        ? Promise.resolve()
        : new Promise<void>((resolve) => waiters.push({ count, resolve })),
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    },
  };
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
  responseOnlyTerms.push(`:${String(port)}`);
  return port;
}

/** A real Prisma client that is expected to be unable to connect: skip the startup query. */
class LazyPrisma extends PrismaService {
  override async onModuleInit(): Promise<void> {
    // The connection is only attempted when a probe queries.
  }
}

interface StartOptions {
  /** A database URL expected to be unreachable at startup (default: the harness database). */
  readonly unreachableDatabaseUrl?: string;
  /** A storage endpoint (default: the Compose MinIO). Fake credentials go with it. */
  readonly storageEndpoint?: string;
  readonly timeouts?: HealthCheckTimeouts;
}

interface Running {
  readonly app: INestApplication<Server>;
  readonly server: Server;
  readonly transcript: string[];
  stop(): Promise<void>;
}

let databaseName = '';
let databaseUrl = '';
let running: Running | undefined;
const silent: Silent[] = [];

/** The real AppModule, with the real probes and a real logger writing to a capture. */
async function start(options: StartOptions = {}): Promise<Running> {
  const transcript: string[] = [];
  const logger = new ApiLogger(
    createJsonLogger({
      write: (line: string) => {
        transcript.push(line);
      },
    }),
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
  const builder = Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(AppConfig)
    .useValue(config)
    .overrideProvider(ApiLogger)
    .useValue(logger)
    .overrideProvider(HEALTH_CHECK_TIMEOUTS)
    .useValue(options.timeouts ?? DEFAULT_HEALTH_CHECK_TIMEOUTS);
  if (options.unreachableDatabaseUrl !== undefined) {
    builder.overrideProvider(PrismaService).useValue(new LazyPrisma(config));
  }
  const module = await builder.compile();
  const app = module.createNestApplication<INestApplication<Server>>({ logger });
  registerRequestId(app);
  await app.listen(0, '127.0.0.1');
  return {
    app,
    server: app.getHttpServer(),
    transcript,
    stop: async () => {
      // Hung connections end first, or closing the database pool would wait for them.
      await Promise.all(silent.splice(0).map((entry) => entry.close()));
      await app.close();
      expectNoLeak('log transcript', transcript.join(''), leakTerms);
    },
  };
}

function expectNoLeak(label: string, text: string, terms: readonly string[]): void {
  const found = terms.filter((term) => term !== '' && text.includes(term));
  expect({ label, found }).toEqual({ label, found: [] });
}

function current(): Running {
  if (running === undefined) throw new Error('No application is running');
  return running;
}

/** A probe request. Every response is scanned for hostnames, credentials and raw errors. */
async function probe(path: '/health/live' | '/health/ready'): Promise<Response> {
  const response = await request(current().server).get(path);
  expectNoLeak(
    path,
    JSON.stringify({ status: response.status, headers: response.headers, text: response.text }),
    [...leakTerms, ...responseOnlyTerms],
  );
  expect(response.headers['cache-control']).toBe('no-store');
  // Probes are infrastructure endpoints: neither envelope shape may describe the body.
  const body: unknown = response.body;
  expect(successEnvelopeSchema(z.unknown()).safeParse(body).success).toBe(false);
  expect(errorEnvelopeSchema.safeParse(body).success).toBe(false);
  return response;
}

async function ready(): Promise<{ httpStatus: number; report: z.output<typeof readySchema> }> {
  const response = await probe('/health/ready');
  return { httpStatus: response.status, report: readySchema.parse(response.body) };
}

async function live(): Promise<void> {
  const response = await probe('/health/live');
  expect(response.status).toBe(200);
  expect(liveSchema.parse(response.body)).toEqual({ status: 'up' });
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
  // A database of its own, so the lost-database scenario affects nothing else. Only the app
  // connects to it afterwards.
  const db = await connectTestDatabase(`health_${workerKey()}`);
  databaseName = db.name;
  databaseUrl = db.url;
  await db.disconnect();

  const source = new URL(process.env.DATABASE_URL ?? 'postgresql://invalid');
  const bucket = process.env.S3_BUCKET_ATTACHMENTS ?? '';
  const endpoint = new URL(process.env.S3_ENDPOINT ?? 'http://invalid');
  leakTerms = [
    FAKE_DB_PASSWORD,
    FAKE_S3_KEY_ID,
    FAKE_S3_SECRET,
    source.password,
    process.env.S3_ACCESS_KEY_ID ?? '',
    process.env.S3_SECRET_ACCESS_KEY ?? '',
    databaseName,
    bucket,
    '127.0.0.1',
    'localhost',
    'ECONNREFUSED',
    'ECONNRESET',
    'ETIMEDOUT',
    "Can't reach",
    'AbortError',
    'TimeoutError',
    'not currently accepting',
    'terminating connection',
    'getaddrinfo',
  ];
  responseOnlyTerms = [`:${source.port}`, `:${endpoint.port}`, source.username];
});

afterEach(async () => {
  await running?.stop();
  running = undefined;
});

describe('GET /health/live and /health/ready', () => {
  it('is ready when PostgreSQL and S3 both answer, with the probes outside the envelope', async () => {
    running = await start();

    await live();
    const { httpStatus, report } = await ready();

    expect(httpStatus).toBe(200);
    expect(report).toEqual({
      status: 'ready',
      checks: { database: { status: 'up' }, storage: { status: 'up' } },
    });
    expect(logged(running.transcript, 'health.dependency_down')).toEqual([]);
  });

  it('is not ready when PostgreSQL is lost while the app runs, live stays up, and it recovers', async () => {
    running = await start();
    expect((await ready()).report.status).toBe('ready');
    // The app holds its own sessions on this database, so cutting them off is meaningful.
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

      await live();
      const { httpStatus, report } = await ready();

      expect(httpStatus).toBe(503);
      expect(report.status).toBe('unavailable');
      expect(report.checks.database).toEqual({ status: 'down', reason: 'UNAVAILABLE' });
      expect(report.checks.storage).toEqual({ status: 'up' });
      expect(logged(running.transcript, 'health.dependency_down')).toEqual([
        expect.objectContaining({
          level: 40,
          dependency: 'database',
          reason: 'UNAVAILABLE',
          requestId: expect.any(String) as unknown,
        }) as unknown,
      ]);
    } finally {
      await withAdmin(async (admin) => {
        await admin.query(`ALTER DATABASE ${quoteName(databaseName)} WITH ALLOW_CONNECTIONS true`);
      });
    }

    const recovered = await ready();
    expect(recovered.httpStatus).toBe(200);
    expect(recovered.report.status).toBe('ready');
  });

  it('is not ready when PostgreSQL is at an address nothing listens on, and live stays up', async () => {
    const port = await closedPort();
    running = await start({
      unreachableDatabaseUrl: `postgresql://health-user:${FAKE_DB_PASSWORD}@127.0.0.1:${String(port)}/health`,
    });

    await live();
    const { httpStatus, report } = await ready();

    expect(httpStatus).toBe(503);
    expect(report).toEqual({
      status: 'unavailable',
      checks: {
        database: { status: 'down', reason: 'UNAVAILABLE' },
        storage: { status: 'up' },
      },
    });
  });

  it('reports a TIMEOUT when PostgreSQL accepts a connection and never answers', async () => {
    const server = await silentServer();
    silent.push(server);
    running = await start({
      unreachableDatabaseUrl: `postgresql://health-user:${FAKE_DB_PASSWORD}@127.0.0.1:${String(server.port)}/health`,
      timeouts: SHORT_TIMEOUTS,
    });

    const { httpStatus, report } = await ready();

    expect(httpStatus).toBe(503);
    expect(report.status).toBe('unavailable');
    expect(report.checks.database).toEqual({ status: 'down', reason: 'TIMEOUT' });
    // The server really received the check's connection, so the timeout is not a refusal.
    await server.waitForConnections(1);
    await live();
  });

  it('is degraded, not unavailable, when S3 is at an address nothing listens on', async () => {
    const port = await closedPort();
    running = await start({ storageEndpoint: `http://127.0.0.1:${String(port)}` });

    await live();
    const { httpStatus, report } = await ready();

    expect(httpStatus).toBe(200);
    expect(report).toEqual({
      status: 'degraded',
      checks: {
        database: { status: 'up' },
        storage: { status: 'down', reason: 'UNAVAILABLE' },
      },
    });
    expect(logged(running.transcript, 'health.dependency_down')).toEqual([
      expect.objectContaining({
        level: 40,
        dependency: 'storage',
        reason: 'UNAVAILABLE',
      }) as unknown,
    ]);
  });

  it('reports a TIMEOUT when S3 accepts a connection and never answers', async () => {
    const server = await silentServer();
    silent.push(server);
    running = await start({
      storageEndpoint: `http://127.0.0.1:${String(server.port)}`,
      timeouts: SHORT_TIMEOUTS,
    });

    const { httpStatus, report } = await ready();

    expect(httpStatus).toBe(200);
    expect(report.status).toBe('degraded');
    expect(report.checks.storage).toEqual({ status: 'down', reason: 'TIMEOUT' });
    await server.waitForConnections(1);
  });

  it('calls no dependency for live, while ready does', async () => {
    const database = await silentServer();
    const storage = await silentServer();
    silent.push(database, storage);
    running = await start({
      unreachableDatabaseUrl: `postgresql://health-user:${FAKE_DB_PASSWORD}@127.0.0.1:${String(database.port)}/health`,
      storageEndpoint: `http://127.0.0.1:${String(storage.port)}`,
      timeouts: SHORT_TIMEOUTS,
    });

    await live();
    await live();
    await live();
    expect([database.connections(), storage.connections()]).toEqual([0, 0]);

    const { httpStatus, report } = await ready();
    expect(httpStatus).toBe(503);
    expect(report).toEqual({
      status: 'unavailable',
      checks: {
        database: { status: 'down', reason: 'TIMEOUT' },
        storage: { status: 'down', reason: 'TIMEOUT' },
      },
    });
    // The counters work: ready reached both servers.
    await Promise.all([database.waitForConnections(1), storage.waitForConnections(1)]);
  });

  it('shares one unfinished call between concurrent ready probes', async () => {
    const storage = await silentServer();
    silent.push(storage);
    running = await start({
      storageEndpoint: `http://127.0.0.1:${String(storage.port)}`,
      timeouts: SHORT_TIMEOUTS,
    });

    const results = await Promise.all(Array.from({ length: 20 }, () => ready()));

    for (const result of results) {
      expect(result.httpStatus).toBe(200);
      expect(result.report.checks.storage).toEqual({ status: 'down', reason: 'TIMEOUT' });
    }
    expect(storage.connections()).toBe(1);
  });
});
