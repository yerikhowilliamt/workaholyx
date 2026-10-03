import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { type ErrorEnvelope, errorEnvelopeSchema } from '@workaholyx/contracts';

import { AppModule } from '../app.module.js';
import { ENVIRONMENT } from '../config/config.module.js';
import type { Environment } from '../config/environment.js';
import { TEST_ALLOWED_ORIGIN, testEnvironment } from '../testing/environment.js';
import {
  EXCEPTION_MESSAGE,
  handlerCalls,
  INTERNAL_ERROR_MESSAGE,
  ValidationTestModule,
} from '../testing/http/validation-test.module.js';

// The real AppModule (global pipe and filter) plus test-only routes, served
// over real HTTP on loopback.
const EXAMPLE_ID = '0192f3c4-5b6a-7c8d-9e0f-1a2b3c4d5e6f';
const environment: Environment = testEnvironment();

let app: INestApplication;
let baseUrl: string;

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule, ValidationTestModule] })
    .overrideProvider(ENVIRONMENT)
    .useValue(environment)
    .compile();
  app = moduleRef.createNestApplication({ logger: false });
  await app.listen(0, '127.0.0.1');
  baseUrl = await app.getUrl();
});

afterAll(async () => {
  await app.close();
});

afterEach(() => {
  jest.restoreAllMocks();
});

interface Reply {
  status: number;
  text: string;
  json: unknown;
}

async function send(path: string, init: RequestInit = {}): Promise<Reply> {
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    // Sent from the allowed origin, as the web app does (B1.9): these tests are
    // about validation and logging, not the origin check.
    headers: {
      origin: TEST_ALLOWED_ORIGIN,
      ...(init.headers as Record<string, string> | undefined),
    },
  });
  const text = await response.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, text, json };
}

function post(path: string, body: string, headers: Record<string, string> = {}): Promise<Reply> {
  return send(path, {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/** Parses the body with the contract schema, so a wrong shape fails the test. */
function envelope(reply: Reply): ErrorEnvelope {
  return errorEnvelopeSchema.strict().parse(reply.json);
}

describe('validation pipe and error envelope', () => {
  it('passes a valid payload to the handler as the parsed value only', async () => {
    const reply = await post(
      `/__test/examples/${EXAMPLE_ID}`,
      JSON.stringify({ title: '  Plan  ', priority: 'HIGH', extra: 'dropped' }),
    );
    expect(reply.status).toBe(201);
    expect(reply.json).toEqual({
      params: { exampleId: EXAMPLE_ID },
      body: { title: 'Plan', priority: 'HIGH', tags: [] },
    });
  });

  it('rejects an invalid body with 400 VALIDATION_FAILED and one issue per field', async () => {
    const reply = await post(
      `/__test/examples/${EXAMPLE_ID}`,
      JSON.stringify({ title: '', tags: ['ok', ''] }),
    );
    expect(reply.status).toBe(400);
    const body = envelope(reply);
    expect(body.code).toBe('VALIDATION_FAILED');
    expect(body.message).toBe('The request is invalid.');
    expect(body.details.map(({ location, path, code }) => ({ location, path, code }))).toEqual(
      expect.arrayContaining([
        { location: 'body', path: ['title'], code: 'too_small' },
        { location: 'body', path: ['priority'], code: 'invalid_value' },
        { location: 'body', path: ['tags', 1], code: 'too_small' },
      ]),
    );
    expect(body.details).toHaveLength(3);
    for (const issue of body.details) expect(issue.message.length).toBeGreaterThan(0);
  });

  it('rejects a missing body with 400 VALIDATION_FAILED for the body as a whole', async () => {
    const reply = await send(`/__test/examples/${EXAMPLE_ID}`, { method: 'POST' });
    expect(reply.status).toBe(400);
    const body = envelope(reply);
    expect(body.code).toBe('VALIDATION_FAILED');
    expect(body.details).toEqual([
      expect.objectContaining({ location: 'body', path: [], code: 'invalid_type' }),
    ]);
  });

  it('rejects invalid path parameters with 400 and location params', async () => {
    const reply = await post(
      '/__test/examples/not-a-uuid',
      JSON.stringify({ title: 'Plan', priority: 'LOW' }),
    );
    expect(reply.status).toBe(400);
    const body = envelope(reply);
    expect(body.code).toBe('VALIDATION_FAILED');
    expect(body.details).toEqual([
      expect.objectContaining({ location: 'params', path: ['exampleId'] }),
    ]);
  });

  it('returns a generic 500 envelope for an unhandled error, with no message or stack in the body', async () => {
    const reply = await send('/__test/examples/fail/now');
    expect(reply.status).toBe(500);
    expect(envelope(reply)).toEqual({
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred.',
      details: [],
      requestId: expect.any(String),
    });
    expect(reply.text).not.toContain('secret internal detail');
    expect(reply.text).not.toContain(INTERNAL_ERROR_MESSAGE);
    expect(reply.text).not.toMatch(/\bat \S+ \(|\.ts:\d+|\.js:\d+|stack/i);
  });

  it('fails closed with 500 when a route reads a body without a schema', async () => {
    const reply = await post('/__test/examples/unchecked/body', JSON.stringify({ anything: true }));
    expect(reply.status).toBe(500);
    expect(envelope(reply).code).toBe('INTERNAL_ERROR');
    expect(reply.text).not.toContain('anything');
  });

  it('fails closed with 500 when a route reads a single path parameter', async () => {
    const reply = await send(`/__test/examples/single/${EXAMPLE_ID}`);
    expect(reply.status).toBe(500);
    expect(envelope(reply).code).toBe('INTERNAL_ERROR');
  });

  it('returns 400 MALFORMED_REQUEST for malformed JSON', async () => {
    const reply = await post(`/__test/examples/${EXAMPLE_ID}`, '{"title": ');
    expect(reply.status).toBe(400);
    expect(envelope(reply)).toEqual({
      code: 'MALFORMED_REQUEST',
      message: 'The request could not be read.',
      details: [],
      requestId: expect.any(String),
    });
  });

  it('returns 404 NOT_FOUND for an unknown route without echoing the path', async () => {
    const reply = await send('/no-such-route-xyz');
    expect(reply.status).toBe(404);
    expect(envelope(reply).code).toBe('NOT_FOUND');
    expect(reply.text).not.toContain('no-such-route-xyz');
  });

  it('creates the requestId on the server and ignores an incoming x-request-id header', async () => {
    const first = envelope(
      await send('/nothing', { headers: { 'x-request-id': 'client-chosen-id' } }),
    );
    const second = envelope(await send('/nothing'));
    expect(first.requestId).not.toBe('client-chosen-id');
    expect(first.requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(second.requestId).not.toBe(first.requestId);
  });
});

// Cases found by the B0.9 blind-spot audit (2026-09-27).
describe('error envelope: statuses outside the validation pipe', () => {
  it('returns 413 MALFORMED_REQUEST for a body over the limit, without an error log', async () => {
    const logged = jest.spyOn(Logger.prototype, 'error');
    const big = JSON.stringify({ title: 'x'.repeat(200_000), priority: 'LOW' });
    for (const path of [`/__test/examples/${EXAMPLE_ID}`, '/no-such-route-xyz']) {
      const reply = await post(path, big);
      expect(reply.status).toBe(413);
      expect(envelope(reply)).toEqual({
        code: 'MALFORMED_REQUEST',
        message: 'The request could not be read.',
        details: [],
        requestId: expect.any(String),
      });
    }
    expect(logged).not.toHaveBeenCalled();
  });

  it('returns 415 MALFORMED_REQUEST for an unsupported body encoding', async () => {
    const reply = await post(`/__test/examples/${EXAMPLE_ID}`, '{}', {
      'content-encoding': 'x-unknown',
    });
    expect(reply.status).toBe(415);
    expect(envelope(reply).code).toBe('MALFORMED_REQUEST');
  });

  it('returns 400 MALFORMED_REQUEST for malformed percent-encoding in the path', async () => {
    const reply = await send('/__test/examples/single/%E0%A4%A');
    expect(reply.status).toBe(400);
    expect(envelope(reply).code).toBe('MALFORMED_REQUEST');
  });

  it('keeps the status of a 4xx exception but never echoes its message', async () => {
    const reply = await send('/__test/examples/throw/forbidden');
    expect(reply.status).toBe(403);
    expect(envelope(reply).code).toBe('MALFORMED_REQUEST');
    expect(reply.text).not.toContain(EXCEPTION_MESSAGE);
  });

  it('keeps a deliberate 503 as INTERNAL_ERROR with the generic message', async () => {
    const reply = await send('/__test/examples/throw/unavailable');
    expect(reply.status).toBe(503);
    expect(envelope(reply)).toEqual({
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred.',
      details: [],
      requestId: expect.any(String),
    });
    expect(reply.text).not.toContain(EXCEPTION_MESSAGE);
  });

  it.each(['redirect', 'string', 'null'])('returns a generic 500 for a thrown %s', async (kind) => {
    const reply = await send(`/__test/examples/throw/${kind}`);
    expect(reply.status).toBe(500);
    expect(envelope(reply).code).toBe('INTERNAL_ERROR');
    expect(reply.text).not.toContain(EXCEPTION_MESSAGE);
  });
});

describe('validation pipe: parts and schema kinds', () => {
  it('fails closed with 500 when a query parameter is typed with a schemaDto', async () => {
    handlerCalls.count = 0;
    const reply = await send('/__test/examples/query/typed?limit=999&extra=1');
    expect(reply.status).toBe(500);
    expect(envelope(reply).code).toBe('INTERNAL_ERROR');
    expect(handlerCalls.count).toBe(0);
  });

  it('reports one failed part when both params and body are invalid', async () => {
    handlerCalls.count = 0;
    const reply = await post('/__test/examples/not-a-uuid', JSON.stringify({ title: '' }));
    expect(reply.status).toBe(400);
    const body = envelope(reply);
    expect(body.code).toBe('VALIDATION_FAILED');
    expect(new Set(body.details.map(({ location }) => location)).size).toBe(1);
    expect(handlerCalls.count).toBe(0);
  });

  it('accepts a valid body for a schema with an async refinement', async () => {
    const reply = await post('/__test/examples/async/body', JSON.stringify({ name: 'a' }));
    expect(reply.status).toBe(201);
    expect(reply.json).toEqual({ name: 'a' });
  });

  it('validates a body typed with a schema from @workaholyx/contracts', async () => {
    const valid = await post(
      '/__test/examples/contract/body',
      JSON.stringify({ location: 'body', path: ['a', 1], code: 'x', message: 'y', extra: 1 }),
    );
    expect(valid.status).toBe(201);
    expect(valid.json).toEqual({ location: 'body', path: ['a', 1], code: 'x', message: 'y' });

    const invalid = await post('/__test/examples/contract/body', JSON.stringify({ location: 'x' }));
    expect(invalid.status).toBe(400);
    expect(envelope(invalid).code).toBe('VALIDATION_FAILED');
  });
});
