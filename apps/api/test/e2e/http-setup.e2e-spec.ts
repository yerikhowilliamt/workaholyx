import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Controller, Get, Header, Req } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { errorEnvelopeSchema, successEnvelopeSchema } from '@workaholyx/contracts';
import request, { type Response } from 'supertest';
import { z } from 'zod';
import { AppModule } from '../../src/app.module';
import { AppConfig, parseEnvironment } from '../../src/common/config/config.module';
import { CONFIGURED_VALUES } from '../../src/common/config/configured-values';
import { configureApp } from '../../src/common/http/configure-app';
import { Public } from '../../src/common/http/route-access';
import { ApiLogger, createJsonLogger } from '../../src/common/logging/logger.module';
import { connectTestDatabase, type TestDatabase, workerKey } from '../integration/database';

// Documentation-range addresses (RFC 5737), never a real client.
const CLIENT = '203.0.113.7';
const EARLIER_HOP = '198.51.100.23';
const FAKE_REQUEST_ID = 'fake-request-id-0001';
const ipSchema = successEnvelopeSchema(z.strictObject({ ip: z.string().nullable() }));

// Only this test module knows these controllers.
@Public()
@Controller('http-setup-test')
class HttpSetupTestController {
  @Get('ok')
  ok() {
    return { result: 'ready' };
  }

  @Get('ip')
  ip(@Req() req: { ip?: string }) {
    return { ip: req.ip ?? null };
  }

  @Get('own-cache')
  @Header('Cache-Control', 'private, max-age=60')
  ownCache() {
    return { result: 'cached' };
  }

  @Get('boom')
  boom(): never {
    throw new Error('fake-private-error-details');
  }
}

// No mark: the session guard answers 401.
@Controller('http-setup-private')
class HttpSetupPrivateController {
  @Get('ok')
  ok() {
    return { result: 'private' };
  }
}

interface Running {
  readonly app: NestExpressApplication;
  readonly server: Server;
  readonly transcript: string[];
}

let db: TestDatabase;

/** The real AppModule with the production HTTP setup and a log capture. */
async function start(trustedProxies: string, host: string): Promise<Running> {
  const transcript: string[] = [];
  const logger = new ApiLogger(
    createJsonLogger({ write: (line: string) => transcript.push(line) }),
  );
  const config = new AppConfig(
    parseEnvironment({
      ...process.env,
      DATABASE_URL: db.url,
      TRUSTED_PROXY_ADDRESSES: trustedProxies,
    }),
    CONFIGURED_VALUES,
  );
  const module = await Test.createTestingModule({
    imports: [AppModule],
    controllers: [HttpSetupTestController, HttpSetupPrivateController],
  })
    .overrideProvider(AppConfig)
    .useValue(config)
    .overrideProvider(ApiLogger)
    .useValue(logger)
    .compile();
  const app = module.createNestApplication<NestExpressApplication>({ logger });
  configureApp(app, config);
  await app.listen(0, host);
  return { app, server: app.getHttpServer(), transcript };
}

/** Requests go to 127.0.0.1, also when the server listens on `::`. */
function client(running: Running): ReturnType<typeof request> {
  const { port } = running.server.address() as AddressInfo;
  return request(`http://127.0.0.1:${String(port)}`);
}

function ipOf(response: Response): string | null {
  expect(response.status).toBe(200);
  return ipSchema.parse(response.body).data.ip;
}

function expectSetup(response: Response, cacheControl = 'no-store'): void {
  expect(response.headers['x-powered-by']).toBeUndefined();
  expect(response.headers['cache-control']).toBe(cacheControl);
  expect(response.headers['x-request-id']).toEqual(expect.any(String));
}

beforeAll(async () => {
  db = await connectTestDatabase(`e2e_${workerKey()}`);
});

afterAll(async () => {
  await db.disconnect();
});

describe('HTTP setup headers', () => {
  let running: Running;

  beforeAll(async () => {
    running = await start('', '127.0.0.1');
  });

  afterAll(async () => {
    await running.app.close();
  });

  it('sends no X-Powered-By and no-store on a JSON response', async () => {
    const response = await client(running).get('/http-setup-test/ok');
    expect(response.status).toBe(200);
    expectSetup(response);
  });

  it('sends no-store on an error envelope thrown by a route', async () => {
    const response = await client(running).get('/http-setup-test/boom');
    expect(response.status).toBe(500);
    errorEnvelopeSchema.parse(response.body);
    expectSetup(response);
  });

  it('sends no-store on the 404 envelope of an unknown path', async () => {
    const response = await client(running).get('/http-setup-unknown');
    expect(response.status).toBe(404);
    errorEnvelopeSchema.parse(response.body);
    expectSetup(response);
  });

  it("sends no-store on the session guard's 401 envelope", async () => {
    const response = await client(running).get('/http-setup-private/ok');
    expect(response.status).toBe(401);
    expect(errorEnvelopeSchema.parse(response.body).code).toBe('UNAUTHENTICATED');
    expectSetup(response);
  });

  it('sends no-store on a 304 answered from the ETag', async () => {
    const first = await client(running).get('/http-setup-test/ok');
    const etag: unknown = first.headers.etag;
    if (typeof etag !== 'string') throw new Error('the response carries no ETag');
    const response = await client(running).get('/http-setup-test/ok').set('If-None-Match', etag);
    expect(response.status).toBe(304);
    expectSetup(response);
  });

  it("keeps a route's own Cache-Control", async () => {
    const response = await client(running).get('/http-setup-test/own-cache');
    expect(response.status).toBe(200);
    expectSetup(response, 'private, max-age=60');
  });

  it('sends no-store on the envelope of a body the JSON parser rejects', async () => {
    // The parser answers before routing, so the path needs no POST route.
    const response = await client(running)
      .post('/http-setup-test/ok')
      .set('Content-Type', 'application/json')
      .send('{"label": ');
    expect(response.status).toBe(400);
    expect(errorEnvelopeSchema.parse(response.body).code).toBe('VALIDATION_ERROR');
    expectSetup(response);
  });

  it('answers OPTIONS on a path with a route through the 404 envelope (B2.12 note)', async () => {
    const response = await client(running).options('/http-setup-test/ok');
    expect(response.status).toBe(404);
    errorEnvelopeSchema.parse(response.body);
    expect(response.headers.allow).toBeUndefined();
    expectSetup(response);
  });
});

describe('client IP with no trusted proxy', () => {
  let running: Running;

  beforeAll(async () => {
    running = await start('', '127.0.0.1');
  });

  afterAll(async () => {
    await running.app.close();
  });

  it('is the socket peer and ignores X-Forwarded-For', async () => {
    const response = await client(running)
      .get('/http-setup-test/ip')
      .set('X-Forwarded-For', CLIENT);
    expect(ipOf(response)).toBe('127.0.0.1');
  });
});

describe('client IP behind a listed proxy', () => {
  let running: Running;

  beforeAll(async () => {
    running = await start('127.0.0.1', '127.0.0.1');
  });

  afterAll(async () => {
    await running.app.close();
    // The completion lines never carry a client address.
    const log = running.transcript.join('');
    expect(log).not.toContain(CLIENT);
    expect(log).not.toContain(EARLIER_HOP);
  });

  it('is the X-Forwarded-For client', async () => {
    const response = await client(running)
      .get('/http-setup-test/ip')
      .set('X-Forwarded-For', CLIENT);
    expect(ipOf(response)).toBe(CLIENT);
  });

  it('is the rightmost entry when the header has several', async () => {
    const response = await client(running)
      .get('/http-setup-test/ip')
      .set('X-Forwarded-For', `${EARLIER_HOP}, ${CLIENT}`);
    expect(ipOf(response)).toBe(CLIENT);
  });

  it('skips a listed entry on the right of the header', async () => {
    const response = await client(running)
      .get('/http-setup-test/ip')
      .set('X-Forwarded-For', `${CLIENT}, 127.0.0.1`);
    expect(ipOf(response)).toBe(CLIENT);
  });

  it('is the peer when the proxy sends no X-Forwarded-For', async () => {
    const response = await client(running).get('/http-setup-test/ip');
    expect(ipOf(response)).toBe('127.0.0.1');
  });

  it('is a malformed rightmost entry verbatim, so B2.8 must validate it before use', async () => {
    const response = await client(running)
      .get('/http-setup-test/ip')
      .set('X-Forwarded-For', 'not-an-ip');
    expect(ipOf(response)).toBe('not-an-ip');
  });
});

describe('client IP on a server listening on ::', () => {
  it('trusts a mapped listed peer for both the client IP and the request ID', async () => {
    const running = await start('127.0.0.1', '::');
    try {
      const response = await client(running)
        .get('/http-setup-test/ip')
        .set('X-Forwarded-For', CLIENT)
        .set('X-Request-Id', FAKE_REQUEST_ID);
      expect(ipOf(response)).toBe(CLIENT);
      expect(response.headers['x-request-id']).toBe(FAKE_REQUEST_ID);
    } finally {
      await running.app.close();
    }
  });

  it('keeps the socket address of an unlisted peer when a proxy is listed', async () => {
    const running = await start('127.0.0.1', '::');
    try {
      const { port } = running.server.address() as AddressInfo;
      // From ::1 the peer is not the listed 127.0.0.1.
      const response = await request(`http://[::1]:${String(port)}`)
        .get('/http-setup-test/ip')
        .set('X-Forwarded-For', CLIENT)
        .set('X-Request-Id', FAKE_REQUEST_ID);
      expect(ipOf(response)).toBe('::1');
      expect(response.headers['x-request-id']).not.toBe(FAKE_REQUEST_ID);
    } finally {
      await running.app.close();
    }
  });

  it('keeps the mapped form of an unlisted peer', async () => {
    const running = await start('', '::');
    try {
      const response = await client(running)
        .get('/http-setup-test/ip')
        .set('X-Forwarded-For', CLIENT)
        .set('X-Request-Id', FAKE_REQUEST_ID);
      expect(ipOf(response)).toBe('::ffff:127.0.0.1');
      expect(response.headers['x-request-id']).not.toBe(FAKE_REQUEST_ID);
    } finally {
      await running.app.close();
    }
  });
});
