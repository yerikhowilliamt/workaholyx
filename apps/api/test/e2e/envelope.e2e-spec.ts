import type { Server } from 'node:http';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  type INestApplication,
  Param,
  Post,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  ERROR_HTTP_STATUS,
  type ErrorCode,
  errorCodeSchema,
  errorEnvelopeSchema,
  paginatedEnvelopeSchema,
  successEnvelopeSchema,
} from '@workaholyx/contracts';
import request, { type Response } from 'supertest';
import { z } from 'zod';
import { AppModule } from '../../src/app.module';
import { AppConfig, parseEnvironment } from '../../src/common/config/config.module';
import { CONFIGURED_VALUES } from '../../src/common/config/configured-values';
import { cursorPage } from '../../src/common/http/envelope.interceptor';
import { ApiException } from '../../src/common/http/exception.filter';
import { Public } from '../../src/common/http/route-access';
import { connectTestDatabase, type TestDatabase, workerKey } from '../integration/database';

const readySchema = z.strictObject({ result: z.literal('ready') });
const itemSchema = z.strictObject({ id: z.string().min(1) });
const inputSchema = z.strictObject({
  label: z.string().trim().min(1, 'Required').regex(/^ok$/, 'Invalid value'),
  count: z.number().int('Must be an integer').positive('Must be positive'),
});
const meta = { nextCursor: 'opaque-cursor', hasMore: true, limit: 2 };

// Only this test module knows this controller. Production AppModule has no endpoints yet.
@Public()
@Controller('envelope-test')
class EnvelopeTestController {
  @Get('success')
  success() {
    return { result: 'ready' };
  }

  @Post('validated')
  validated(@Body({ schema: inputSchema }) input: z.output<typeof inputSchema>) {
    return input;
  }

  @Post('accepted')
  @HttpCode(202)
  accepted() {
    return { result: 'ready' };
  }

  @Get('page')
  page() {
    return cursorPage([{ id: 'item-1' }], meta);
  }

  @Get('last-page')
  lastPage() {
    return cursorPage([], { nextCursor: null, hasMore: false, limit: 2 });
  }

  @Get('ordinary-meta')
  ordinaryMeta() {
    return { items: [{ id: 'item-1' }], meta };
  }

  @Get('empty')
  empty(): undefined {
    return undefined;
  }

  @Get('outcome')
  outcome() {
    return { outcome: 'NOT_APPLIED' };
  }

  @Get('already-enveloped')
  alreadyEnveloped() {
    return { data: { result: 'ready' }, errors: null, code: 'OK', status: 200 };
  }

  @Get('unhandled')
  unhandled(): never {
    throw new Error('fake-private-error-details', { cause: new Error('fake-private-cause') });
  }

  @Post('missing-schema')
  missingSchema(@Body() input: unknown) {
    return input;
  }

  @Get('http/:status')
  httpException(
    @Param('status', { schema: z.coerce.number().int().min(400).max(599) }) status: number,
  ): never {
    throw new HttpException(
      { message: 'fake-private-http-details', stack: 'fake-private-stack', data: 'fake-private' },
      status,
    );
  }

  @Get('api/:code')
  apiException(@Param('code', { schema: errorCodeSchema }) code: ErrorCode): never {
    const exception = new ApiException(code);
    exception.message = 'fake-private-message';
    exception.cause = new Error('fake-private-cause');
    throw exception;
  }

  @Get('api-invalid/:kind')
  invalidApiException(
    @Param('kind', { schema: z.enum(['unknown', 'missing']) }) kind: 'unknown' | 'missing',
  ): never {
    // Codes only a cast or a non-null assertion can produce.
    const codes = { unknown: 'NOT_A_CONTRACT_CODE', missing: undefined };
    throw new ApiException(codes[kind] as ErrorCode);
  }

  @Get('bad-page/:kind')
  badPage(@Param('kind', { schema: z.enum(['limit', 'cursor', 'hasMore']) }) kind: string) {
    return cursorPage([], {
      nextCursor: kind === 'cursor' ? '' : 'opaque-cursor',
      hasMore: kind !== 'hasMore',
      limit: kind === 'limit' ? 0 : 2,
    });
  }
}

// The codes a plain HttpException maps to by status; every other code needs ApiException.
const GENERIC_CODES = [
  'VALIDATION_ERROR',
  'UNAUTHENTICATED',
  'FORBIDDEN',
  'NOT_FOUND',
  'INTERNAL_ERROR',
] as const;

const generic500 = {
  data: null,
  errors: [{ code: 'INTERNAL_ERROR', field: null, message: 'Internal server error' }],
  code: 'INTERNAL_ERROR',
  status: 500,
};

/** Parse every HTTP JSON body with its actual contract before making assertions. */
function parseResponse<T extends z.ZodType>(response: Response, schema: T): z.output<T> {
  expect(response.headers['content-type']).toMatch(/application\/json/);
  const body = schema.parse(JSON.parse(response.text) as unknown);
  expect(body).toHaveProperty('status', response.status);
  return body;
}

/** Evidence contains only the test controller's synthetic payloads, never environment data. */
function evidence(label: string, response: Response): void {
  if (process.env.ENVELOPE_HTTP_EVIDENCE === '1') {
    console.info(`${label}: HTTP ${String(response.status)} ${response.text}`);
  }
}

describe('HTTP response envelope (real AppModule)', () => {
  let app: INestApplication<Server>;
  let db: TestDatabase;
  let server: Server;

  beforeAll(async () => {
    db = await connectTestDatabase(`e2e_${workerKey()}`);
    const config = new AppConfig(
      parseEnvironment({ ...process.env, DATABASE_URL: db.url }),
      CONFIGURED_VALUES,
    );
    const module = await Test.createTestingModule({
      imports: [AppModule],
      controllers: [EnvelopeTestController],
    })
      .overrideProvider(AppConfig)
      .useValue(config)
      .compile();
    app = module.createNestApplication<INestApplication<Server>>({ logger: false });
    await app.init();
    server = app.getHttpServer();
  });

  afterAll(async () => {
    await app.close();
    await db.disconnect();
  });

  it('wraps success with the actual HTTP status and no meta', async () => {
    const response = await request(server).get('/envelope-test/success').expect(200);
    const body = parseResponse(response, successEnvelopeSchema(readySchema));
    expect(body).toEqual({ data: { result: 'ready' }, errors: null, code: 'OK', status: 200 });
    expect(body).not.toHaveProperty('meta');
    evidence('success', response);
  });

  it('uses the default POST 201 and returns the pipe-normalized input', async () => {
    const response = await request(server)
      .post('/envelope-test/validated')
      .send({ label: ' ok ', count: 1 })
      .expect(201);
    expect(parseResponse(response, successEnvelopeSchema(inputSchema))).toEqual({
      data: { label: 'ok', count: 1 },
      errors: null,
      code: 'OK',
      status: 201,
    });
  });

  it('uses an explicit handler HTTP status', async () => {
    const response = await request(server).post('/envelope-test/accepted').expect(202);
    expect(parseResponse(response, successEnvelopeSchema(readySchema)).status).toBe(202);
  });

  it('wraps a marked cursor page', async () => {
    const response = await request(server).get('/envelope-test/page').expect(200);
    expect(parseResponse(response, paginatedEnvelopeSchema(itemSchema))).toEqual({
      data: [{ id: 'item-1' }],
      meta,
      errors: null,
      code: 'OK',
      status: 200,
    });
    evidence('paginated', response);
  });

  it('wraps the final cursor page', async () => {
    const response = await request(server).get('/envelope-test/last-page').expect(200);
    expect(parseResponse(response, paginatedEnvelopeSchema(itemSchema))).toEqual({
      data: [],
      meta: { nextCursor: null, hasMore: false, limit: 2 },
      errors: null,
      code: 'OK',
      status: 200,
    });
  });

  it('does not mistake an ordinary DTO with meta for a cursor page', async () => {
    const response = await request(server).get('/envelope-test/ordinary-meta').expect(200);
    const schema = successEnvelopeSchema(
      z.strictObject({
        items: z.array(itemSchema),
        meta: z.strictObject({
          nextCursor: z.literal('opaque-cursor'),
          hasMore: z.literal(true),
          limit: z.literal(2),
        }),
      }),
    );
    expect(parseResponse(response, schema).data).toEqual({ items: [{ id: 'item-1' }], meta });
  });

  it('normalizes undefined to null', async () => {
    const response = await request(server).get('/envelope-test/empty').expect(200);
    expect(parseResponse(response, successEnvelopeSchema(z.null()))).toEqual({
      data: null,
      errors: null,
      code: 'OK',
      status: 200,
    });
  });

  it('returns a non-error command outcome in data', async () => {
    const response = await request(server).get('/envelope-test/outcome').expect(200);
    const schema = successEnvelopeSchema(z.strictObject({ outcome: z.literal('NOT_APPLIED') }));
    expect(parseResponse(response, schema).data).toEqual({ outcome: 'NOT_APPLIED' });
  });

  it('returns one validation error per failed field over HTTP', async () => {
    const response = await request(server)
      .post('/envelope-test/validated')
      .send({ label: '', count: -1.5 })
      .expect(400);
    expect(parseResponse(response, errorEnvelopeSchema)).toEqual({
      data: null,
      errors: [
        { code: 'VALIDATION_ERROR', field: 'body.label', message: 'Required' },
        { code: 'VALIDATION_ERROR', field: 'body.count', message: 'Must be an integer' },
      ],
      code: 'VALIDATION_ERROR',
      status: 400,
    });
    evidence('invalid', response);
  });

  it('redacts an unhandled error', async () => {
    const response = await request(server).get('/envelope-test/unhandled').expect(500);
    expect(parseResponse(response, errorEnvelopeSchema)).toEqual(generic500);
    expect(response.text).not.toMatch(/fake-private|stack|cause/);
    evidence('unhandled', response);
  });

  it('returns a generic 500 when a route has no schema', async () => {
    const response = await request(server)
      .post('/envelope-test/missing-schema')
      .send({ label: 'ok' })
      .expect(500);
    expect(parseResponse(response, errorEnvelopeSchema)).toEqual(generic500);
  });

  it('rejects a handler-produced envelope', async () => {
    const response = await request(server).get('/envelope-test/already-enveloped').expect(500);
    expect(parseResponse(response, errorEnvelopeSchema)).toEqual(generic500);
  });

  it.each(GENERIC_CODES.map((code) => [code, ERROR_HTTP_STATUS[code]] as const))(
    'maps contract code %s to its HTTP status',
    async (code, status) => {
      const response = await request(server)
        .get(`/envelope-test/http/${String(status)}`)
        .expect(status);
      const body = parseResponse(response, errorEnvelopeSchema);
      expect(body.code).toBe(code);
      expect(body.data).toBeNull();
      expect(body.errors).toHaveLength(1);
      expect(body.errors[0]?.code).toBe(code);
      expect(body.errors[0]?.field).toBeNull();
      expect(body.errors[0]?.message).toEqual(expect.any(String));
      expect(response.text).not.toMatch(/fake-private|stack|cause/);
    },
  );

  it.each(Object.keys(ERROR_HTTP_STATUS) as ErrorCode[])(
    'returns contract code %s from an ApiException with its status and a fixed message',
    async (code) => {
      const status = ERROR_HTTP_STATUS[code];
      const response = await request(server).get(`/envelope-test/api/${code}`).expect(status);
      expect(parseResponse(response, errorEnvelopeSchema)).toEqual({
        data: null,
        errors: [{ code, field: null, message: expect.any(String) as string }],
        code,
        status,
      });
      expect(response.text).not.toMatch(/fake-private|stack|cause|exception\.filter/);
    },
  );

  // 413 and 415 included: only the global parsers' own refusals of those statuses answer 400.
  it.each([409, 413, 415, 429, 503])(
    'normalizes unsupported HTTP %i to a generic 500',
    async (status) => {
      const response = await request(server)
        .get(`/envelope-test/http/${String(status)}`)
        .expect(500);
      expect(parseResponse(response, errorEnvelopeSchema)).toEqual(generic500);
    },
  );

  it.each(['unknown', 'missing'])(
    'answers a generic 500 for an ApiException without a contract code (%s)',
    async (kind) => {
      const response = await request(server).get(`/envelope-test/api-invalid/${kind}`).expect(500);
      expect(parseResponse(response, errorEnvelopeSchema)).toEqual(generic500);
    },
  );

  it.each(['limit', 'cursor', 'hasMore'])('rejects malformed cursor page %s', async (kind) => {
    const response = await request(server).get(`/envelope-test/bad-page/${kind}`).expect(500);
    expect(parseResponse(response, errorEnvelopeSchema)).toEqual(generic500);
  });

  it('envelopes a Nest route-not-found error', async () => {
    const response = await request(server).get('/not-a-route').expect(404);
    expect(parseResponse(response, errorEnvelopeSchema)).toEqual({
      data: null,
      errors: [{ code: 'NOT_FOUND', field: null, message: 'Not found' }],
      code: 'NOT_FOUND',
      status: 404,
    });
  });
});
