// The origin check and the rate limits through the real AppModule and the production HTTP
// setup, on real PostgreSQL sessions: 403 before 401, no CORS header, per-IP limits behind a
// listed proxy and without one, per-IP limits counting 401 answers, per-account limits per
// user, the 429 envelope with Retry-After, and no address, key, email or token in any log line.
import { type IncomingMessage, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  All,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Patch,
  Post,
  Put,
  type INestApplication,
} from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { errorEnvelopeSchema, successEnvelopeSchema } from '@workaholyx/contracts';
import request, { type Response } from 'supertest';
import { z } from 'zod';
import { AppModule } from '../../src/app.module';
import { AppConfig, parseEnvironment } from '../../src/common/config/config.module';
import { CONFIGURED_VALUES } from '../../src/common/config/configured-values';
import { PrismaService } from '../../src/common/database/prisma.service';
import { configureApp } from '../../src/common/http/configure-app';
import { RateLimit, RateLimiter } from '../../src/common/http/rate-limit';
import { Public } from '../../src/common/http/route-access';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { ApiLogger, createJsonLogger } from '../../src/common/logging/logger.module';
import { SESSION_COOKIE } from '../../src/modules/identity/session.guard';
import { createSession } from '../../src/modules/identity/sessions';
import { connectTestDatabase, type TestDatabase, workerKey } from '../integration/database';

const PUBLIC_ORIGIN = 'https://app.workaholyx.test';
const OTHER_ORIGIN = 'https://attacker.example.test';
// Documentation-range addresses (RFC 5737), never a real client.
const CLIENT = '203.0.113.7';
const OTHER_CLIENT = '198.51.100.23';
const PEER = '127.0.0.1';
const FAKE_EMAIL_KEY = 'fake-limited-user@example.test';
const WINDOW = 3600;

const resultSchema = successEnvelopeSchema(z.strictObject({ result: z.string() }));
const keySchema = z.strictObject({ key: z.string() });

/** How often the handler of the every-method route ran. */
let anyCalls = 0;

// Only this test module knows these controllers.
@Public()
@Controller('protection-test')
class OriginTestController {
  // Every method: OPTIONS and an unusual one such as PURGE reach the guards here.
  @All('any')
  any() {
    anyCalls += 1;
    return { result: 'any' };
  }

  @Get('write')
  read() {
    return { result: 'read' };
  }

  @Post('write')
  @HttpCode(200)
  post() {
    return { result: 'written' };
  }

  @Put('write')
  put() {
    return { result: 'written' };
  }

  @Patch('write')
  patch() {
    return { result: 'written' };
  }

  @Delete('write')
  remove() {
    return { result: 'written' };
  }
}

// No mark: the session guard answers 401.
@Controller('protection-private')
class PrivateTestController {
  @Get('read')
  read() {
    return { result: 'read' };
  }

  @Post('write')
  @HttpCode(200)
  post() {
    return { result: 'written' };
  }
}

@Controller('limit-test')
class LimitTestController {
  constructor(private readonly limiter: RateLimiter) {}

  @Public()
  @Get('ip')
  @RateLimit({ name: 'test-ip', by: 'ip', limit: 2, windowSeconds: WINDOW })
  ip() {
    return { result: 'ip' };
  }

  // No session mark: anonymous requests are answered 401 by the session guard.
  @Get('ip-private')
  @RateLimit({ name: 'test-ip-private', by: 'ip', limit: 2, windowSeconds: WINDOW })
  ipPrivate() {
    return { result: 'private' };
  }

  @Public()
  @Post('ip-body')
  @HttpCode(200)
  @RateLimit({ name: 'test-ip-body', by: 'ip', limit: 2, windowSeconds: WINDOW })
  ipBody(@Body({ schema: keySchema }) input: z.output<typeof keySchema>) {
    return { result: input.key.length > 0 ? 'body' : 'empty' };
  }

  @Public()
  @Post('ip-origin')
  @HttpCode(200)
  @RateLimit({ name: 'test-ip-origin', by: 'ip', limit: 2, windowSeconds: WINDOW })
  ipOrigin() {
    return { result: 'origin' };
  }

  @Get('both')
  @RateLimit({ name: 'test-both-ip', by: 'ip', limit: 3, windowSeconds: WINDOW })
  @RateLimit({ name: 'test-both-account', by: 'account', limit: 2, windowSeconds: WINDOW })
  both() {
    return { result: 'both' };
  }

  @Post('account-body')
  @HttpCode(200)
  @RateLimit({ name: 'test-account-body', by: 'account', limit: 2, windowSeconds: WINDOW })
  accountBody(@Body({ schema: keySchema }) input: z.output<typeof keySchema>) {
    return { result: input.key.length > 0 ? 'body' : 'empty' };
  }

  @Get('account')
  @RateLimit({ name: 'test-account', by: 'account', limit: 2, windowSeconds: WINDOW })
  account() {
    return { result: 'account' };
  }

  @Public()
  @Get('account-public')
  @RateLimit({ name: 'test-account-public', by: 'account', limit: 2, windowSeconds: WINDOW })
  accountPublic() {
    return { result: 'unreachable' };
  }

  @Public()
  @Post('consume')
  @HttpCode(200)
  consume(@Body({ schema: keySchema }) input: z.output<typeof keySchema>) {
    this.limiter.consume('test-consume', input.key, 1, WINDOW);
    return { result: 'consumed' };
  }
}

// The controller's mark applies together with a method's own mark.
@Public()
@Controller('limit-class-test')
@RateLimit({ name: 'test-class', by: 'ip', limit: 3, windowSeconds: WINDOW })
class ClassLimitTestController {
  @Get('marked')
  @RateLimit({ name: 'test-class-method', by: 'ip', limit: 2, windowSeconds: WINDOW })
  marked() {
    return { result: 'marked' };
  }

  @Get('unmarked')
  unmarked() {
    return { result: 'unmarked' };
  }
}

interface Running {
  readonly app: INestApplication;
  readonly server: Server;
  readonly transcript: string[];
}

let db: TestDatabase;
const started: Running[] = [];
/** Every value no log line may hold: addresses, keys, cookies, tokens, emails. */
const secrets: string[] = [CLIENT, OTHER_CLIENT, PEER, FAKE_EMAIL_KEY];

/** A fresh app (and so a fresh limiter) with the production HTTP setup and a log capture. */
async function start(trustedProxies = ''): Promise<Running> {
  const transcript: string[] = [];
  const logger = new ApiLogger(
    createJsonLogger({ write: (line: string) => transcript.push(line) }),
  );
  const config = new AppConfig(
    parseEnvironment({
      ...process.env,
      DATABASE_URL: db.url,
      PUBLIC_ORIGIN,
      TRUSTED_PROXY_ADDRESSES: trustedProxies,
    }),
    CONFIGURED_VALUES,
  );
  const module = await Test.createTestingModule({
    imports: [AppModule],
    controllers: [
      OriginTestController,
      PrivateTestController,
      LimitTestController,
      ClassLimitTestController,
    ],
  })
    .overrideProvider(AppConfig)
    .useValue(config)
    .overrideProvider(ApiLogger)
    .useValue(logger)
    .compile();
  const app = module.createNestApplication<NestExpressApplication>({ logger });
  configureApp(app, config);
  await app.listen(0, PEER);
  const running = { app, server: app.getHttpServer(), transcript };
  started.push(running);
  return running;
}

function client(running: Running): ReturnType<typeof request> {
  const { port } = running.server.address() as AddressInfo;
  return request(`http://${PEER}:${String(port)}`);
}

/** What the checks below read: a supertest response or a raw one. */
interface Answer {
  readonly status: number;
  readonly body: unknown;
  readonly headers: Record<string, unknown>;
}

/** A raw request: a repeated header or an unusual method, which supertest does not send. */
async function raw(
  running: Running,
  method: string,
  path: string,
  headers: Record<string, string | string[]>,
): Promise<Answer> {
  const { port } = running.server.address() as AddressInfo;
  const [response, text] = await new Promise<[IncomingMessage, string]>((resolve, reject) => {
    httpRequest({ host: PEER, port, path, method, headers }, (incoming) => {
      let received = '';
      incoming.setEncoding('utf8');
      incoming.on('data', (chunk: string) => {
        received += chunk;
      });
      incoming.on('end', () => {
        resolve([incoming, received]);
      });
    })
      .on('error', reject)
      .end();
  });
  return { status: response.statusCode ?? 0, body: JSON.parse(text), headers: response.headers };
}

function expectNoCors(response: Answer): void {
  expect(response.headers['access-control-allow-origin']).toBeUndefined();
  expect(response.headers['access-control-allow-credentials']).toBeUndefined();
}

function expectOk(response: Answer): void {
  expect(response.status).toBe(200);
  resultSchema.parse(response.body);
  expect(response.headers['retry-after']).toBeUndefined();
  expectNoCors(response);
}

function expectError(
  response: Answer,
  code: 'FORBIDDEN' | 'UNAUTHENTICATED' | 'VALIDATION_ERROR' | 'INTERNAL_ERROR',
  status: number,
): void {
  expect(response.status).toBe(status);
  expect(errorEnvelopeSchema.parse(response.body)).toMatchObject({ data: null, code, status });
  expect(response.headers['retry-after']).toBeUndefined();
  expectNoCors(response);
}

function expectLimited(response: Response): void {
  expect(response.status).toBe(429);
  const body = errorEnvelopeSchema.parse(response.body);
  expect(body).toMatchObject({
    data: null,
    code: 'RATE_LIMITED',
    status: 429,
    errors: [{ code: 'RATE_LIMITED', field: null }],
  });
  const wait = response.headers['retry-after'];
  expect(wait).toMatch(/^[1-9][0-9]*$/);
  expect(Number(wait)).toBeLessThanOrEqual(WINDOW);
  expectNoCors(response);
}

async function sessionCookie(userId: string): Promise<string> {
  const { token } = await createSession(db.prisma, { values: CONFIGURED_VALUES }, userId);
  const cookie = `${SESSION_COOKIE}=${token}`;
  secrets.push(token, cookie);
  return cookie;
}

async function verifiedUser(): Promise<string> {
  const userId = uuidv7();
  await db.prisma.user.create({
    data: {
      id: userId,
      email: `user-${userId}@example.test`,
      name: 'Test User',
      emailVerifiedAt: new Date(),
    },
  });
  secrets.push(userId);
  return userId;
}

beforeAll(async () => {
  db = await connectTestDatabase(`e2e_${workerKey()}`);
});

afterAll(async () => {
  for (const running of started) await running.app.close();
  await db.disconnect();
});

describe('origin check', () => {
  let running: Running;

  beforeAll(async () => {
    running = await start();
  });

  it.each(['post', 'put', 'patch', 'delete'] as const)(
    'refuses a cross-origin %s with 403',
    async (method) => {
      const agent = client(running);
      const response = await agent[method]('/protection-test/write').set('Origin', OTHER_ORIGIN);
      expectError(response, 'FORBIDDEN', 403);
    },
  );

  it.each([
    ['Sec-Fetch-Site cross-site', { 'Sec-Fetch-Site': 'cross-site' }],
    ['Sec-Fetch-Site same-site', { 'Sec-Fetch-Site': 'same-site' }],
    ['an unknown Sec-Fetch-Site', { 'Sec-Fetch-Site': 'unknown-value' }],
    [
      'the own Origin with Sec-Fetch-Site cross-site',
      { Origin: PUBLIC_ORIGIN, 'Sec-Fetch-Site': 'cross-site' },
    ],
    ['an empty Sec-Fetch-Site', { 'Sec-Fetch-Site': '' }],
    ['Origin null', { Origin: 'null' }],
    ['an empty Origin', { Origin: '' }],
    ['the own Origin in another letter case', { Origin: PUBLIC_ORIGIN.toUpperCase() }],
    ['the own Origin with a trailing slash', { Origin: `${PUBLIC_ORIGIN}/` }],
  ])('refuses a POST with %s', async (_label, headers) => {
    const response = await client(running).post('/protection-test/write').set(headers);
    expectError(response, 'FORBIDDEN', 403);
  });

  // Node joins a repeated header as `a, b`, which is neither the own origin nor an accepted site.
  it.each<[string, Record<string, string[]>]>([
    ['the own Origin sent twice', { Origin: [PUBLIC_ORIGIN, PUBLIC_ORIGIN] }],
    ['the own Origin and another one', { Origin: [PUBLIC_ORIGIN, OTHER_ORIGIN] }],
    ['Sec-Fetch-Site same-origin sent twice', { 'Sec-Fetch-Site': ['same-origin', 'same-origin'] }],
  ])('refuses a POST with %s', async (_label, headers) => {
    expectError(await raw(running, 'POST', '/protection-test/write', headers), 'FORBIDDEN', 403);
  });

  it.each([
    [
      'the own Origin and Sec-Fetch-Site same-origin',
      { Origin: PUBLIC_ORIGIN, 'Sec-Fetch-Site': 'same-origin' },
    ],
    ['the own Origin only', { Origin: PUBLIC_ORIGIN }],
    ['Sec-Fetch-Site none', { 'Sec-Fetch-Site': 'none' }],
    ['neither header', {}],
  ])('accepts a POST with %s', async (_label, headers) => {
    expectOk(await client(running).post('/protection-test/write').set(headers));
  });

  it('does not check a cross-origin GET or HEAD', async () => {
    const cross = { Origin: OTHER_ORIGIN, 'Sec-Fetch-Site': 'cross-site' };
    expectOk(await client(running).get('/protection-test/write').set(cross));
    const head = await client(running).head('/protection-test/write').set(cross);
    expect(head.status).toBe(200);
    expectNoCors(head);
  });

  it('checks every other method that reaches a route, OPTIONS and an unusual one', async () => {
    const route = '/protection-test/any';
    for (const method of ['OPTIONS', 'PURGE']) {
      expectError(await raw(running, method, route, { Origin: OTHER_ORIGIN }), 'FORBIDDEN', 403);
      expectError(
        await raw(running, method, route, { 'Sec-Fetch-Site': 'cross-site' }),
        'FORBIDDEN',
        403,
      );
    }
    expect(anyCalls).toBe(0);
    for (const method of ['OPTIONS', 'PURGE']) {
      expectOk(await raw(running, method, route, { Origin: PUBLIC_ORIGIN }));
    }
    expect(anyCalls).toBe(2);
  });

  it('answers a cross-origin POST without a session with 403, before authentication', async () => {
    expectError(
      await client(running).post('/protection-private/write').set('Origin', OTHER_ORIGIN),
      'FORBIDDEN',
      403,
    );
    expectError(await client(running).post('/protection-private/write'), 'UNAUTHENTICATED', 401);
  });

  it('sends no CORS header to a preflight', async () => {
    const response = await client(running)
      .options('/protection-test/write')
      .set('Origin', OTHER_ORIGIN)
      .set('Access-Control-Request-Method', 'POST');
    expect(response.status).toBe(404);
    expectNoCors(response);
  });
});

describe('per-IP rate limits without a listed proxy', () => {
  let running: Running;

  beforeAll(async () => {
    running = await start();
  });

  it('counts the peer and ignores X-Forwarded-For', async () => {
    expectOk(await client(running).get('/limit-test/ip').set('X-Forwarded-For', CLIENT));
    expectOk(await client(running).get('/limit-test/ip').set('X-Forwarded-For', OTHER_CLIENT));
    expectLimited(await client(running).get('/limit-test/ip'));
    expectLimited(await client(running).get('/limit-test/ip').set('X-Forwarded-For', CLIENT));
  });

  it('counts anonymous requests that the session guard answers with 401', async () => {
    expectError(await client(running).get('/limit-test/ip-private'), 'UNAUTHENTICATED', 401);
    expectError(await client(running).get('/limit-test/ip-private'), 'UNAUTHENTICATED', 401);
    expectLimited(await client(running).get('/limit-test/ip-private'));
  });

  it('does not count a request the origin check refused, and refuses it first', async () => {
    const route = '/limit-test/ip-origin';
    const cross = () => client(running).post(route).set('Origin', OTHER_ORIGIN);
    for (let i = 0; i < 5; i += 1) expectError(await cross(), 'FORBIDDEN', 403);
    expectOk(await client(running).post(route));
    expectOk(await client(running).post(route));
    expectLimited(await client(running).post(route));
    expectError(await cross(), 'FORBIDDEN', 403);
  });

  it('adds a controller mark to a method mark', async () => {
    const marked = () => client(running).get('/limit-class-test/marked');
    const unmarked = () => client(running).get('/limit-class-test/unmarked');
    expectOk(await marked());
    expectOk(await marked());
    // The method mark refuses first, so the controller mark does not count this request.
    expectLimited(await marked());
    expectOk(await unmarked());
    expectLimited(await unmarked());
  });

  it('counts a request before its body is validated', async () => {
    const route = '/limit-test/ip-body';
    expectError(await client(running).post(route).send({ wrong: 1 }), 'VALIDATION_ERROR', 400);
    expectError(await client(running).post(route).send({}), 'VALIDATION_ERROR', 400);
    expectLimited(await client(running).post(route).send({ key: 'valid' }));
  });

  it('sets Retry-After when a handler consume() refuses', async () => {
    const route = '/limit-test/consume';
    expectOk(await client(running).post(route).send({ key: FAKE_EMAIL_KEY }));
    expectLimited(await client(running).post(route).send({ key: FAKE_EMAIL_KEY }));
    expectOk(
      await client(running)
        .post(route)
        .send({ key: `other-${FAKE_EMAIL_KEY}` }),
    );
  });
});

describe('per-IP rate limits behind a listed proxy', () => {
  let running: Running;

  beforeAll(async () => {
    running = await start(PEER);
  });

  it('counts the X-Forwarded-For client, each client on its own', async () => {
    const as = (address: string) =>
      client(running).get('/limit-test/ip').set('X-Forwarded-For', address);
    expectOk(await as(CLIENT));
    expectOk(await as(CLIENT));
    expectLimited(await as(CLIENT));
    expectOk(await as(OTHER_CLIENT));
    expectOk(await as(`${CLIENT}, ${OTHER_CLIENT}`));
    expectLimited(await as(OTHER_CLIENT));
  });
});

describe('per-account rate limits', () => {
  let running: Running;

  beforeAll(async () => {
    running = await start();
  });

  it('keeps one counter per user', async () => {
    const first = await sessionCookie(await verifiedUser());
    const other = await sessionCookie(await verifiedUser());
    const route = '/limit-test/account';
    expectOk(await client(running).get(route).set('Cookie', first));
    expectOk(await client(running).get(route).set('Cookie', first));
    expectLimited(await client(running).get(route).set('Cookie', first));
    expectOk(await client(running).get(route).set('Cookie', other));
  });

  it('shares the counter between two sessions of one user', async () => {
    const userId = await verifiedUser();
    const first = await sessionCookie(userId);
    const second = await sessionCookie(userId);
    const route = '/limit-test/account';
    expectOk(await client(running).get(route).set('Cookie', first));
    expectOk(await client(running).get(route).set('Cookie', second));
    expectLimited(await client(running).get(route).set('Cookie', first));
  });

  it('counts the per-IP mark also when the per-account mark then refuses', async () => {
    const first = await sessionCookie(await verifiedUser());
    const other = await sessionCookie(await verifiedUser());
    const route = '/limit-test/both';
    expectOk(await client(running).get(route).set('Cookie', first));
    expectOk(await client(running).get(route).set('Cookie', first));
    expectLimited(await client(running).get(route).set('Cookie', first));
    // The other user has no request counted: this refusal is the per-IP mark's third count.
    expectLimited(await client(running).get(route).set('Cookie', other));
  });

  it('counts a per-account request before its body is validated', async () => {
    const cookie = await sessionCookie(await verifiedUser());
    const post = (body: object) =>
      client(running).post('/limit-test/account-body').set('Cookie', cookie).send(body);
    expectError(await post({ wrong: 1 }), 'VALIDATION_ERROR', 400);
    expectError(await post({}), 'VALIDATION_ERROR', 400);
    expectLimited(await post({ key: 'valid' }));
  });

  it('looks the session up once, with a per-account mark as without one', async () => {
    const cookie = await sessionCookie(await verifiedUser());
    const queryRaw = jest.spyOn(running.app.get(PrismaService), '$queryRaw');
    const lookups = async (route: string) => {
      queryRaw.mockClear();
      expectOk(await client(running).get(route).set('Cookie', cookie));
      return queryRaw.mock.calls.filter(([query]) =>
        JSON.stringify(query).includes('FROM sessions'),
      ).length;
    };
    try {
      expect(await lookups('/protection-private/read')).toBe(1);
      expect(await lookups('/limit-test/account')).toBe(1);
    } finally {
      queryRaw.mockRestore();
    }
  });

  it('fails closed with 500 on a route without a session', async () => {
    expectError(await client(running).get('/limit-test/account-public'), 'INTERNAL_ERROR', 500);
  });
});

describe('logs', () => {
  it('hold no client address, rate-limit key, email, cookie or token', () => {
    const lines = started.flatMap((running) => running.transcript);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      for (const secret of secrets) expect(line).not.toContain(secret);
    }
    expect(lines.filter((line) => line.includes('"code":"RATE_LIMITED"')).length).toBeGreaterThan(
      0,
    );
  });
});
