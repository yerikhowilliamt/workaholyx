import { request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Body, Controller, Get, type INestApplication, Param, Post, Query } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { errorEnvelopeSchema } from '@workaholyx/contracts';
import request, { type Response } from 'supertest';
import { z } from 'zod';
import { AppModule } from '../../src/app.module';
import { AppConfig, parseEnvironment } from '../../src/common/config/config.module';
import { CONFIGURED_VALUES } from '../../src/common/config/configured-values';
import { Public } from '../../src/common/http/route-access';
import { ApiLogger, createJsonLogger } from '../../src/common/logging/logger.module';
import { registerRequestId } from '../../src/common/middleware/request-id.middleware';
import { connectTestDatabase, type TestDatabase, workerKey } from '../integration/database';

type LogLine = Record<string, unknown>;

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const LOOPBACK = ['127.0.0.1', '::1'];
const inputSchema = z.strictObject({ label: z.string().min(1) });

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Handlers the tests park in, so two requests are provably in flight at once. */
const gates = {
  a: { entered: deferred(), release: deferred() },
  b: { entered: deferred(), release: deferred() },
};

// Only this test module knows this controller. Production AppModule has no endpoints yet.
@Public()
@Controller('request-id-test')
class RequestIdTestController {
  constructor(private readonly logger: ApiLogger) {}

  @Get('ok')
  ok() {
    return { result: 'ready' };
  }

  @Post('validated')
  validated(@Body({ schema: inputSchema }) input: z.output<typeof inputSchema>) {
    return input;
  }

  @Get('boom')
  boom(): never {
    throw new Error('fake-private-error-details');
  }

  @Get('items/:id')
  item(
    @Param('id', { schema: z.string().min(1) }) id: string,
    @Query('token', { schema: z.string().optional() }) token: string | undefined,
  ) {
    return { received: [id.length, token?.length ?? 0] };
  }

  @Get('hold/:name')
  async hold(@Param('name', { schema: z.enum(['a', 'b']) }) name: 'a' | 'b') {
    gates[name].entered.resolve();
    await gates[name].release.promise;
    this.logger.write('info', { event: 'test.handler', gate: name }, 'Handler resumed');
    return { gate: name };
  }
}

interface Running {
  readonly app: INestApplication<Server>;
  readonly server: Server;
  readonly port: number;
  /** Everything the application logged since it started, never drained. */
  readonly transcript: string[];
  /**
   * Waits until this many completion lines were logged since the last call, then returns the
   * lines of that period. The completion line is written as the response ends, which may be
   * after the client already has the response.
   */
  until(requests: number): Promise<LogLine[]>;
}

let db: TestDatabase;

/** The real AppModule with a real logger writing to a capture, and the production wiring. */
async function start(trustedProxies?: readonly string[]): Promise<Running> {
  const transcript: string[] = [];
  let wake: (() => void) | undefined;
  const logger = new ApiLogger(
    createJsonLogger({
      write: (line: string) => {
        transcript.push(line);
        wake?.();
      },
    }),
  );
  const config = new AppConfig(
    parseEnvironment({ ...process.env, DATABASE_URL: db.url }),
    CONFIGURED_VALUES,
  );
  const module = await Test.createTestingModule({
    imports: [AppModule],
    controllers: [RequestIdTestController],
  })
    .overrideProvider(AppConfig)
    .useValue(config)
    .overrideProvider(ApiLogger)
    .useValue(logger)
    .compile();
  const app = module.createNestApplication<INestApplication<Server>>({ logger });
  registerRequestId(app, trustedProxies === undefined ? undefined : { trustedProxies });
  await app.listen(0, '127.0.0.1');
  const server = app.getHttpServer();
  // Startup lines are not part of any request.
  let drained = transcript.length;
  const pending = (): LogLine[] =>
    transcript
      .slice(drained)
      .join('')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as LogLine);
  return {
    app,
    server,
    port: (server.address() as AddressInfo).port,
    transcript,
    until: async (requests) => {
      while (pending().filter((line) => line.event === 'http.request').length < requests) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      wake = undefined;
      const lines = pending();
      drained = transcript.length;
      return lines;
    },
  };
}

function requestId(response: Response): string {
  const value: unknown = response.headers['x-request-id'];
  expect(typeof value).toBe('string');
  return value as string;
}

/** Real captured lines are shown only on request; they hold no secrets (see assertions). */
function evidence(label: string, lines: LogLine[]): void {
  if (process.env.REQUEST_ID_EVIDENCE === '1') {
    console.info(`${label}:\n${lines.map((line) => JSON.stringify(line)).join('\n')}`);
  }
}

/** A raw request, for header shapes supertest cannot express (a header sent twice). */
function rawGet(
  port: number,
  headers: Record<string, string | string[]>,
): Promise<IncomingHttpHeaders> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path: '/request-id-test/ok', headers },
      (res) => {
        res.resume();
        res.on('end', () => {
          resolve(res.headers);
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

beforeAll(async () => {
  db = await connectTestDatabase(`e2e_${workerKey()}`);
});

afterAll(async () => {
  await db.disconnect();
});

describe('request ID with no trusted proxy (real AppModule)', () => {
  let running: Running;

  beforeAll(async () => {
    running = await start();
  });

  afterAll(async () => {
    await running.app.close();
  });

  it.each([
    ['a 200 success', () => request(running.server).get('/request-id-test/ok'), 200],
    [
      'a 201 created',
      () => request(running.server).post('/request-id-test/validated').send({ label: 'ok' }),
      201,
    ],
    [
      'a 400 validation error',
      () => request(running.server).post('/request-id-test/validated').send({ label: '' }),
      400,
    ],
    ['a 500 unhandled error', () => request(running.server).get('/request-id-test/boom'), 500],
    ['a 404 for an unknown route', () => request(running.server).get('/not-a-route'), 404],
  ])('every response carries X-Request-Id: %s', async (_name, send, status) => {
    const response = await send();
    expect(response.status).toBe(status);
    expect(requestId(response)).toMatch(UUID_V7);
    await running.until(1);
  });

  it('carries X-Request-Id on a response to a body the parser rejects', async () => {
    const response = await request(running.server)
      .post('/request-id-test/validated')
      .set('Content-Type', 'application/json')
      .send('{"label": ');
    expect(response.status).toBeGreaterThanOrEqual(400);
    const id = requestId(response);
    expect(id).toMatch(UUID_V7);
    const lines = await running.until(1);
    evidence('body rejected by the parser', lines);
    expect(lines.find((line) => line.event === 'http.request')).toMatchObject({
      requestId: id,
      route: null,
      status: response.status,
    });
  });

  it('gives each request its own ID', async () => {
    const ids = new Set<string>();
    for (let index = 0; index < 3; index += 1) {
      ids.add(requestId(await request(running.server).get('/request-id-test/ok')));
    }
    expect(ids.size).toBe(3);
    await running.until(3);
  });

  it('puts the same ID in every log line of a failing request', async () => {
    const response = await request(running.server).get('/request-id-test/boom').expect(500);
    const id = requestId(response);
    const lines = await running.until(1);
    evidence('failing request', lines);

    expect(lines.map((line) => line.event)).toEqual(['http.exception', 'http.request']);
    for (const line of lines) expect(line.requestId).toBe(id);
    expect(lines[1]).toMatchObject({
      status: 500,
      outcome: 'SERVER_ERROR',
      route: '/request-id-test/boom',
    });
    expect(running.transcript.join('')).not.toContain('fake-private-error-details');
  });

  it('keeps the IDs of two requests in flight at once apart', async () => {
    const first = request(running.server)
      .get('/request-id-test/hold/a')
      .then((response) => response);
    const second = request(running.server)
      .get('/request-id-test/hold/b')
      .then((response) => response);
    await Promise.all([gates.a.entered.promise, gates.b.entered.promise]);
    // Release in the opposite order of arrival.
    gates.b.release.resolve();
    gates.a.release.resolve();
    const [a, b] = await Promise.all([first, second]);
    const lines = await running.until(2);
    evidence('two requests in flight', lines);

    expect(requestId(a)).not.toBe(requestId(b));
    for (const [gate, response] of [
      ['a', a],
      ['b', b],
    ] as const) {
      const own = lines.filter((line) => line.requestId === requestId(response));
      expect(own.map((line) => line.event).sort()).toEqual(['http.request', 'test.handler']);
      expect(own.find((line) => line.event === 'test.handler')).toMatchObject({ gate });
    }
    expect(lines).toHaveLength(4);
  });

  it('logs the designed completion fields and nothing from the request', async () => {
    const response = await request(running.server)
      .get('/request-id-test/items/path-secret-value?token=query-secret-value')
      .set('Authorization', 'Bearer header-secret-value')
      .set('Cookie', 'session=cookie-secret-value')
      .expect(200);
    const lines = await running.until(1);
    evidence('completion line', lines);

    expect(lines).toEqual([
      {
        level: 30,
        time: expect.any(String) as unknown,
        service: 'workaholyx-api',
        pid: process.pid,
        event: 'http.request',
        requestId: requestId(response),
        method: 'GET',
        route: '/request-id-test/items/:id',
        status: 200,
        outcome: 'OK',
        durationMs: expect.any(Number) as unknown,
        msg: 'HTTP request completed',
      },
    ]);
    const raw = running.transcript.join('');
    for (const secret of [
      'path-secret-value',
      'query-secret-value',
      'header-secret-value',
      'cookie-secret-value',
    ]) {
      expect(raw).not.toContain(secret);
    }
  });

  it('logs an unknown route without a template', async () => {
    await request(running.server).get('/not-a-route').expect(404);
    const lines = await running.until(1);
    expect(lines.find((line) => line.event === 'http.request')).toMatchObject({
      status: 404,
      outcome: 'CLIENT_ERROR',
      route: null,
    });
  });

  it('replaces an incoming ID when no proxy is trusted, and never logs it', async () => {
    const marker = 'untrusted-marker-0001';
    const response = await request(running.server)
      .get('/request-id-test/boom')
      .set('X-Request-Id', marker)
      .expect(500);
    const id = requestId(response);
    expect(id).not.toBe(marker);
    expect(id).toMatch(UUID_V7);
    const lines = await running.until(1);
    evidence('untrusted incoming header', lines);
    for (const line of lines) expect(line.requestId).toBe(id);
    expect(running.transcript.join('')).not.toContain(marker);
    expect(JSON.stringify(response.headers)).not.toContain(marker);
  });

  it('keeps the envelope exactly as before and never puts the ID in it', async () => {
    const notFound = await request(running.server).get('/not-a-route').expect(404);
    expect(errorEnvelopeSchema.parse(JSON.parse(notFound.text) as unknown)).toEqual({
      data: null,
      errors: [{ code: 'NOT_FOUND', field: null, message: 'Not found' }],
      code: 'NOT_FOUND',
      status: 404,
    });
    const failed = await request(running.server).get('/request-id-test/boom').expect(500);
    expect(errorEnvelopeSchema.parse(JSON.parse(failed.text) as unknown)).toEqual({
      data: null,
      errors: [{ code: 'INTERNAL_ERROR', field: null, message: 'Internal server error' }],
      code: 'INTERNAL_ERROR',
      status: 500,
    });
    expect(notFound.text).not.toContain(requestId(notFound));
    expect(failed.text).not.toContain(requestId(failed));
    await running.until(2);
  });
});

describe('request ID behind a trusted proxy (loopback is trusted)', () => {
  let running: Running;

  beforeAll(async () => {
    running = await start(LOOPBACK);
  });

  afterAll(async () => {
    await running.app.close();
  });

  it('adopts a valid incoming ID and logs it on every line', async () => {
    const incoming = 'proxy-issued.id_0001';
    const response = await request(running.server)
      .get('/request-id-test/boom')
      .set('X-Request-Id', incoming)
      .expect(500);
    expect(requestId(response)).toBe(incoming);
    const lines = await running.until(1);
    evidence('trusted incoming header', lines);
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line.requestId).toBe(incoming);
  });

  it.each([
    ['too short', 'short'],
    ['too long', 'a'.repeat(65)],
    ['a space', 'invalid marker with spaces'],
    ['a forbidden character', 'invalid;marker-0001'],
  ])('replaces an incoming ID that is %s, and never logs it', async (_name, incoming) => {
    const response = await request(running.server)
      .get('/request-id-test/ok')
      .set('X-Request-Id', incoming)
      .expect(200);
    expect(requestId(response)).toMatch(UUID_V7);
    await running.until(1);
    expect(running.transcript.join('')).not.toContain(incoming);
  });

  it('replaces an incoming ID sent twice, and never logs either value', async () => {
    const headers = await rawGet(running.port, {
      'X-Request-Id': ['duplicate-marker-0001', 'duplicate-marker-0002'],
    });
    expect(headers['x-request-id']).toMatch(UUID_V7);
    await running.until(1);
    const raw = running.transcript.join('');
    expect(raw).not.toContain('duplicate-marker-0001');
    expect(raw).not.toContain('duplicate-marker-0002');
  });
});

describe('request ID from a peer that is not a trusted proxy', () => {
  let running: Running;

  beforeAll(async () => {
    // A documentation-range address: the loopback test client is not in this list.
    running = await start(['192.0.2.1']);
  });

  afterAll(async () => {
    await running.app.close();
  });

  it('replaces a well-formed incoming ID and never logs it', async () => {
    const marker = 'outsider-marker-0001';
    const response = await request(running.server)
      .get('/request-id-test/ok')
      .set('X-Request-Id', marker)
      .expect(200);
    expect(requestId(response)).toMatch(UUID_V7);
    expect(requestId(response)).not.toBe(marker);
    await running.until(1);
    expect(running.transcript.join('')).not.toContain(marker);
  });
});
