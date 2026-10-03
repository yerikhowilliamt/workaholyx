import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { type ErrorEnvelope, errorEnvelopeSchema } from '@workaholyx/contracts';

import { AppModule } from '../app.module.js';
import { ENVIRONMENT } from '../config/config.module.js';
import type { Environment } from '../config/environment.js';
import { LOG_DESTINATION } from '../logging/logging.module.js';
import { TEST_ALLOWED_ORIGIN, testEnvironment } from '../testing/environment.js';
import { LogCapture, type LogEntry } from '../testing/logging/log-capture.js';
import { LoggingTestModule } from '../testing/logging/logging-test.module.js';
import { configureHttpApp } from './configure-http-app.js';
import { assignRequestId, REQUEST_ID_HEADER, requestIdOf } from './request-id.js';

// The real AppModule, set up the way main.ts does it (configureHttpApp), served
// over real HTTP on loopback; every log line goes to one in-memory capture.
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SENTINEL = 'SENTINEL';
const PROXY_ID = 'proxy-7f3a.request:42';

const capture = new LogCapture();

function environment(trustedProxyAddresses: readonly string[]): Environment {
  return testEnvironment({ logLevel: 'info', trustedProxyAddresses });
}

async function startApp(trustedProxyAddresses: readonly string[]): Promise<{
  app: INestApplication;
  baseUrl: string;
}> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule, LoggingTestModule] })
    .overrideProvider(ENVIRONMENT)
    .useValue(environment(trustedProxyAddresses))
    .overrideProvider(LOG_DESTINATION)
    .useValue(capture)
    .compile();
  const app = moduleRef.createNestApplication({ bufferLogs: true });
  configureHttpApp(app);
  await app.listen(0, '127.0.0.1');
  return { app, baseUrl: await app.getUrl() };
}

interface Reply {
  status: number;
  headerId: string | null;
  json: unknown;
}

async function send(baseUrl: string, path: string, init: RequestInit = {}): Promise<Reply> {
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
  return { status: response.status, headerId: response.headers.get(REQUEST_ID_HEADER), json };
}

function postJson(
  baseUrl: string,
  path: string,
  body: string,
  headers: Record<string, string> = {},
) {
  return send(baseUrl, path, {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function envelope(reply: Reply): ErrorEnvelope {
  return errorEnvelopeSchema.strict().parse(reply.json);
}

/** Waits for the request's completion line, then returns every captured line. */
async function linesOf(requestId: string): Promise<LogEntry[]> {
  await capture.waitFor(
    (entry) => entry.requestId === requestId && entry.msg?.startsWith('request ') === true,
  );
  return capture.entries();
}

let plain: { app: INestApplication; baseUrl: string };
let behindProxy: { app: INestApplication; baseUrl: string };

beforeAll(async () => {
  plain = await startApp([]);
  behindProxy = await startApp(['127.0.0.1']);
});

afterAll(async () => {
  await plain.app.close();
  await behindProxy.app.close();
});

beforeEach(() => {
  capture.clear();
});

describe('request IDs in logs and error envelopes', () => {
  it('puts the request ID on every line logged during a request', async () => {
    const reply = await postJson(plain.baseUrl, '/__test/logging/log', '{"note":"hello"}');

    expect(reply.status).toBe(201);
    expect(reply.headerId).toMatch(UUID_V7);
    const lines = await linesOf(reply.headerId ?? '');
    expect(lines.map((line) => line.msg)).toEqual(['Handled test request', 'request completed']);
    for (const line of lines) expect(line.requestId).toBe(reply.headerId);
    expect(lines[0]).toMatchObject({ context: 'LoggingTestController', cardId: 'card-1' });
    expect(lines[1]).toMatchObject({
      level: 'info',
      req: { method: 'POST', path: '/__test/logging/log' },
      res: { statusCode: 201 },
    });
    expect(typeof lines[1]?.responseTime).toBe('number');
  });

  it('keeps the request ID on a line logged after an await', async () => {
    const reply = await postJson(plain.baseUrl, '/__test/logging/log-async', '{}');

    expect(reply.status).toBe(201);
    const lines = await linesOf(reply.headerId ?? '');
    expect(lines.map((line) => line.msg)).toEqual(['Handled after await', 'request completed']);
    for (const line of lines) expect(line.requestId).toBe(reply.headerId);
  });

  it('logs an unhandled error with the same ID as the envelope, stack only in the log', async () => {
    const reply = await postJson(plain.baseUrl, '/__test/logging/fail', '{}');

    expect(reply.status).toBe(500);
    const body = envelope(reply);
    expect(body.requestId).toBe(reply.headerId);
    const lines = await linesOf(body.requestId);
    expect(lines.map((line) => [line.level, line.msg])).toEqual([
      ['error', 'Unhandled error'],
      ['error', 'request errored'],
    ]);
    for (const line of lines) expect(line.requestId).toBe(body.requestId);
    expect(lines[0]).toMatchObject({
      context: 'ErrorEnvelopeFilter',
      err: { message: 'test failure' },
    });
    expect(JSON.stringify(lines[0]?.err)).toContain('at ');
    expect(lines[1]).toMatchObject({ errorCode: 'INTERNAL_ERROR', res: { statusCode: 500 } });
  });

  it.each([
    ['malformed JSON', '{"note":', 400],
    ['a body over the limit', JSON.stringify({ note: 'x'.repeat(200_000) }), 413],
  ])(
    'logs a request the body parser rejects (%s) with the envelope ID',
    async (_name, body, status) => {
      const reply = await postJson(plain.baseUrl, '/__test/logging/log', body);

      expect(reply.status).toBe(status);
      const { requestId } = envelope(reply);
      expect(requestId).toBe(reply.headerId);
      const lines = await linesOf(requestId);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        requestId,
        errorCode: 'MALFORMED_REQUEST',
        res: { statusCode: status },
      });
    },
  );

  it('logs an unknown route with the envelope ID', async () => {
    const reply = await send(plain.baseUrl, '/no-such-route');

    const { requestId } = envelope(reply);
    const lines = await linesOf(requestId);
    expect(lines).toEqual([expect.objectContaining({ requestId, errorCode: 'NOT_FOUND' })]);
  });
});

describe('trusted request ID header', () => {
  it('ignores x-request-id when no proxy is configured', async () => {
    const reply = await send(plain.baseUrl, '/no-such-route', {
      headers: { [REQUEST_ID_HEADER]: PROXY_ID },
    });

    const { requestId } = envelope(reply);
    expect(requestId).toMatch(UUID_V7);
    await linesOf(requestId);
    expect(capture.raw()).not.toContain(PROXY_ID);
  });

  it('uses x-request-id from the configured proxy address in the log, header and envelope', async () => {
    const reply = await send(behindProxy.baseUrl, '/no-such-route', {
      headers: { [REQUEST_ID_HEADER]: PROXY_ID },
    });

    expect(reply.headerId).toBe(PROXY_ID);
    expect(envelope(reply).requestId).toBe(PROXY_ID);
    const lines = await linesOf(PROXY_ID);
    expect(lines).toEqual([expect.objectContaining({ requestId: PROXY_ID })]);
  });

  it.each([
    ['a value with spaces', 'not an id'],
    ['a value over 128 characters', 'a'.repeat(129)],
  ])('replaces %s from the trusted proxy with a new ID', async (_name, value) => {
    const reply = await send(behindProxy.baseUrl, '/no-such-route', {
      headers: { [REQUEST_ID_HEADER]: value },
    });

    expect(envelope(reply).requestId).toMatch(UUID_V7);
  });

  it('matches an IPv4 proxy on a dual-stack socket and rejects other peers', () => {
    const request = (remoteAddress: string | undefined) => ({
      headers: { [REQUEST_ID_HEADER]: PROXY_ID },
      socket: { remoteAddress },
    });
    const fromProxy = request('::ffff:10.0.0.2');

    expect(assignRequestId(fromProxy, ['10.0.0.2'])).toBe(PROXY_ID);
    expect(requestIdOf(fromProxy)).toBe(PROXY_ID);
    expect(assignRequestId(request('10.0.0.3'), ['10.0.0.2'])).toMatch(UUID_V7);
    expect(assignRequestId(request(undefined), ['10.0.0.2'])).toMatch(UUID_V7);
  });
});

describe('request logging redaction', () => {
  it('never logs headers, the query string or redacted body fields', async () => {
    const body = JSON.stringify({
      note: 'kept',
      password: `${SENTINEL}-password`,
      title: `${SENTINEL}-card-title`,
      description: `${SENTINEL}-card-description`,
      comment: { body: `${SENTINEL}-comment-body` },
      fileContents: `${SENTINEL}-file-contents`,
    });

    const reply = await postJson(
      plain.baseUrl,
      `/__test/logging/log?token=${SENTINEL}-query`,
      body,
      {
        authorization: `Bearer ${SENTINEL}-authorization`,
        cookie: `sid=${SENTINEL}-cookie`,
      },
    );

    const lines = await linesOf(reply.headerId ?? '');
    expect(capture.raw()).not.toContain(SENTINEL);
    expect(lines[0]).toMatchObject({ received: { note: 'kept', password: '[Redacted]' } });
    expect(lines[1]?.req).toEqual({ method: 'POST', path: '/__test/logging/log' });
  });
});
