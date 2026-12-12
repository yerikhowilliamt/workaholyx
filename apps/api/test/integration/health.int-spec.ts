// Health probes against real PostgreSQL (the integration harness) and the Compose MinIO.
// Failures are injected without stopping Compose: a database that refuses connections while
// the app runs, a closed port, and a TCP server that accepts a connection and never answers.
import { type AddressInfo, createServer, type Server as NetServer, type Socket } from 'node:net';
import { request as httpRequest, type Server } from 'node:http';
import { Controller, type INestApplication, Post, type Type } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { errorEnvelopeSchema, successEnvelopeSchema } from '@workaholyx/contracts';
import request, { type Response } from 'supertest';
import { z } from 'zod';
import { AppModule } from '../../src/app.module';
import { AppConfig, parseEnvironment } from '../../src/common/config/config.module';
import { CONFIGURED_VALUES } from '../../src/common/config/configured-values';
import { PrismaService } from '../../src/common/database/prisma.service';
import { Public } from '../../src/common/http/route-access';
import {
  DEFAULT_HEALTH_CHECK_TIMEOUTS,
  HEALTH_CHECK_TIMEOUTS,
  type HealthCheckTimeouts,
} from '../../src/common/health/health.service';
import { ApiLogger, createJsonLogger } from '../../src/common/logging/logger.module';
import { registerRequestId } from '../../src/common/middleware/request-id.middleware';
import { quoteName, withAdmin } from './global-setup';
import { connectTestDatabase, workerKey } from './database';
import { type RedisProxy, startRedisProxy } from '../support/redis-proxy';

// Obviously fake values for the failure scenarios; none is a real credential.
const FAKE_DB_PASSWORD = 'fake-db-password-health-test';
const FAKE_S3_KEY_ID = 'fake-s3-key-id-health-test';
const FAKE_S3_SECRET = 'fake-s3-secret-health-test';

/** Short deadlines, only for the scenarios that wait for one to pass. */
const SHORT_TIMEOUTS: HealthCheckTimeouts = { databaseMs: 300, storageMs: 300, realtimeMs: 300 };

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type LogLine = Record<string, unknown>;

// Only the probe logging test registers this: another method on a probe route template, which
// is not a probe. Production has no such route.
@Public()
@Controller('health')
class ProbeRoutePostController {
  @Post('live')
  live() {
    return { result: 'posted' };
  }
}

const checkSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('up') }),
  z.strictObject({ status: z.literal('down'), reason: z.enum(['TIMEOUT', 'UNAVAILABLE']) }),
]);
const liveSchema = z.strictObject({ status: z.literal('up') });
const realtimeSchema = z.discriminatedUnion('status', [
  ...checkSchema.options,
  z.strictObject({ status: z.literal('not_configured') }),
]);
const readySchema = z.strictObject({
  status: z.enum(['ready', 'degraded', 'unavailable']),
  checks: z.strictObject({ database: checkSchema, storage: checkSchema, realtime: realtimeSchema }),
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
  /** A Redis address for the realtime link (default: none, so the check is `not_configured`). */
  readonly redisUrl?: string;
  /** The capture logger's level (default: the production level, info). */
  readonly logLevel?: 'debug';
  /** Test-only controllers added next to AppModule's own. */
  readonly controllers?: Type[];
}

interface Running {
  readonly app: INestApplication<Server>;
  readonly server: Server;
  readonly transcript: string[];
  /**
   * Waits until `done` holds for the completion lines logged so far, then returns them. It is
   * re-checked on every log write: the line is written as the response ends, which may be
   * after the client already has the response.
   */
  completions(done: (lines: readonly LogLine[]) => boolean): Promise<LogLine[]>;
  stop(): Promise<void>;
}

let databaseName = '';
let databaseUrl = '';
let running: Running | undefined;
const silent: Silent[] = [];

/** The real AppModule, with the real probes and a real logger writing to a capture. */
async function start(options: StartOptions = {}): Promise<Running> {
  const transcript: string[] = [];
  let wake: (() => void) | undefined;
  const output = createJsonLogger({
    write: (line: string) => {
      transcript.push(line);
      wake?.();
    },
  });
  // Child loggers take their level when created, so set it before the middleware exists.
  if (options.logLevel !== undefined) output.level = options.logLevel;
  const logger = new ApiLogger(output);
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
      REDIS_URL: options.redisUrl,
      ...storage,
    }),
    CONFIGURED_VALUES,
  );
  const builder = Test.createTestingModule({
    imports: [AppModule],
    controllers: options.controllers ?? [],
  })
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
    completions: async (done) => {
      while (!done(logged(transcript, 'http.request'))) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      wake = undefined;
      return logged(transcript, 'http.request');
    },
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

interface Sent {
  readonly method: 'GET' | 'HEAD' | 'POST';
  readonly path: string;
  readonly status: number;
  readonly requestId: string;
}

/** Any request, probe or not. Every response must carry a generated request ID. */
async function call(method: Sent['method'], path: string): Promise<Sent> {
  const agent = request(current().server);
  const response =
    method === 'GET'
      ? await agent.get(path)
      : method === 'HEAD'
        ? await agent.head(path)
        : await agent.post(path);
  const requestId: unknown = response.headers['x-request-id'];
  expect(requestId).toEqual(expect.stringMatching(UUID_V7));
  return { method, path, status: response.status, requestId: requestId as string };
}

/** The completion line exactly as the request ID middleware writes it for a finished response. */
function completionLine(
  sent: Sent,
  level: number,
  route: string | null,
  outcome: 'OK' | 'CLIENT_ERROR' | 'SERVER_ERROR',
): LogLine {
  return {
    level,
    time: expect.any(String) as unknown,
    service: 'workaholyx-api',
    pid: process.pid,
    event: 'http.request',
    requestId: sent.requestId,
    method: sent.method,
    route,
    status: sent.status,
    outcome,
    durationMs: expect.any(Number) as unknown,
    msg: 'HTTP request completed',
  };
}

/** True once a completion line exists for every one of these requests. */
function loggedFor(sent: readonly Sent[]): (lines: readonly LogLine[]) => boolean {
  return (lines) => sent.every((one) => lines.some((line) => line.requestId === one.requestId));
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
      checks: {
        database: { status: 'up' },
        storage: { status: 'up' },
        realtime: { status: 'not_configured' },
      },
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
        realtime: { status: 'not_configured' },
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
        realtime: { status: 'not_configured' },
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
        realtime: { status: 'not_configured' },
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

/** Polls until `done` holds, for a state a client reaches by itself (a reconnect). */
async function waitUntil(done: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error('The expected state was not reached');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('the realtime link in /health/ready', () => {
  let proxy: RedisProxy;

  beforeEach(async () => {
    proxy = await startRedisProxy();
  });

  afterEach(async () => {
    await proxy.close();
  });

  it('is up and ready while Redis answers', async () => {
    running = await start({ redisUrl: proxy.url });

    await waitUntil(async () => (await ready()).report.checks.realtime.status === 'up');
    const { httpStatus, report } = await ready();

    expect(httpStatus).toBe(200);
    expect(report.status).toBe('ready');
    expect(logged(running.transcript, 'realtime.redis')).toEqual([
      expect.objectContaining({ state: 'up' }),
    ]);
  });

  it('is degraded with 200 while the link is down, and ready again after it returns', async () => {
    running = await start({ redisUrl: proxy.url });
    await waitUntil(async () => (await ready()).report.checks.realtime.status === 'up');

    proxy.cut();
    await waitUntil(async () => (await ready()).report.checks.realtime.status === 'down');
    const down = await ready();
    // The reconnect attempts of the cut link are counted by the proxy, so the next assertion
    // sees several of them and not one.
    await waitUntil(() => proxy.refused() >= 3);

    expect(down.httpStatus).toBe(200);
    expect(down.report.status).toBe('degraded');
    expect(down.report.checks.realtime).toEqual({ status: 'down', reason: 'UNAVAILABLE' });
    expect(logged(running.transcript, 'realtime.redis').map(({ state }) => state)).toEqual([
      'up',
      'down',
    ]);

    proxy.restore();
    await waitUntil(async () => (await ready()).report.checks.realtime.status === 'up');
    expect((await ready()).report.status).toBe('ready');
    expect(logged(running.transcript, 'realtime.redis').map(({ state }) => state)).toEqual([
      'up',
      'down',
      'up',
    ]);
  });

  it('starts while Redis is down and reports one down line until it answers', async () => {
    proxy.cut();
    running = await start({ redisUrl: proxy.url });
    await waitUntil(() => proxy.refused() >= 3);

    const { httpStatus, report } = await ready();

    expect(httpStatus).toBe(200);
    expect(report.status).toBe('degraded');
    expect(report.checks.realtime).toEqual({ status: 'down', reason: 'UNAVAILABLE' });
    expect(logged(running.transcript, 'realtime.redis').map(({ state }) => state)).toEqual([
      'down',
    ]);

    proxy.restore();
    await waitUntil(async () => (await ready()).report.checks.realtime.status === 'up');
  });

  it('stays unavailable when the database is down too', async () => {
    const database = await silentServer();
    silent.push(database);
    proxy.cut();
    running = await start({
      unreachableDatabaseUrl: `postgresql://health-user:${FAKE_DB_PASSWORD}@127.0.0.1:${String(database.port)}/health`,
      redisUrl: proxy.url,
      timeouts: SHORT_TIMEOUTS,
    });

    const { httpStatus, report } = await ready();

    expect(httpStatus).toBe(503);
    expect(report.status).toBe('unavailable');
    expect(report.checks.realtime).toEqual({ status: 'down', reason: 'UNAVAILABLE' });
  });
});

describe('completion lines of health probes', () => {
  it('writes no info line for GET and HEAD probes answering 200, and still returns the request ID', async () => {
    running = await start({ controllers: [ProbeRoutePostController] });

    const probes = [
      await call('GET', '/health/live'),
      await call('HEAD', '/health/live'),
      await call('GET', '/health/ready'),
      await call('HEAD', '/health/ready'),
      // Matching is on the route template, which a query string does not change.
      await call('GET', '/health/live?check=1'),
    ];
    for (const sent of probes) expect(sent.status).toBe(200);
    // Not probes, sent last: once their lines exist, a probe line would already be written.
    // Another method on a probe route template, and a probe path inside a query string.
    const posted = await call('POST', '/health/live');
    const queried = await call('GET', '/health?next=/health/live');
    const lines = await current().completions(loggedFor([posted, queried]));

    expect([posted.status, queried.status]).toEqual([201, 404]);
    expect(lines).toEqual([
      completionLine(posted, 30, '/health/live', 'OK'),
      completionLine(queried, 30, null, 'CLIENT_ERROR'),
    ]);
  });

  it('writes the completion line of a successful probe at debug', async () => {
    running = await start({ logLevel: 'debug' });

    const probes = [
      await call('GET', '/health/live'),
      await call('HEAD', '/health/live'),
      await call('GET', '/health/ready'),
      await call('HEAD', '/health/ready'),
    ];
    for (const sent of probes) expect(sent.status).toBe(200);
    const lines = await current().completions(loggedFor(probes));

    expect(lines).toEqual(probes.map((sent) => completionLine(sent, 20, sent.path, 'OK')));
  });

  it('keeps a ready probe answering 503 at info, while live stays quiet', async () => {
    const port = await closedPort();
    running = await start({
      unreachableDatabaseUrl: `postgresql://health-user:${FAKE_DB_PASSWORD}@127.0.0.1:${String(port)}/health`,
    });

    const quiet = [await call('GET', '/health/live'), await call('HEAD', '/health/live')];
    for (const sent of quiet) expect(sent.status).toBe(200);
    const failed = [await call('GET', '/health/ready'), await call('HEAD', '/health/ready')];
    for (const sent of failed) expect(sent.status).toBe(503);
    const lines = await current().completions(loggedFor(failed));

    // Exactly one line per failed probe, and none for live, which was sent first.
    expect(lines).toEqual(
      failed.map((sent) => completionLine(sent, 30, '/health/ready', 'SERVER_ERROR')),
    );
  });

  it('keeps a probe the client aborted at info', async () => {
    const storage = await silentServer();
    silent.push(storage);
    running = await start({
      storageEndpoint: `http://127.0.0.1:${String(storage.port)}`,
      // Longer than the test itself, so the check cannot answer before the client aborts.
      timeouts: {
        ...DEFAULT_HEALTH_CHECK_TIMEOUTS,
        storageMs: 60_000,
      },
    });
    const port = (running.server.address() as AddressInfo).port;

    const client = httpRequest({ host: '127.0.0.1', port, path: '/health/ready' });
    client.on('error', () => undefined);
    client.end();
    // The handler is now waiting on the storage check, and no response has started.
    await storage.waitForConnections(1);
    client.destroy();
    const lines = await current().completions((found) => found.length > 0);

    // The status is still the default 200: an aborted probe gave no answer below 500.
    expect(lines).toEqual([
      {
        level: 30,
        time: expect.any(String) as unknown,
        service: 'workaholyx-api',
        pid: process.pid,
        event: 'http.request',
        requestId: expect.stringMatching(UUID_V7) as unknown,
        method: 'GET',
        route: '/health/ready',
        status: 200,
        outcome: 'ABORTED',
        durationMs: expect.any(Number) as unknown,
        msg: 'HTTP request aborted',
      },
    ]);
  });
});
