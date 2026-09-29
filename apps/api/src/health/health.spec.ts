import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppModule } from '../app.module.js';
import { ENVIRONMENT } from '../config/config.module.js';
import { REQUEST_ID_HEADER } from '../http/request-id.js';
import { configureHttpApp } from '../http/configure-http-app.js';
import { LOG_DESTINATION } from '../logging/logging.module.js';
import { testEnvironment } from '../testing/environment.js';
import { LogCapture } from '../testing/logging/log-capture.js';
import type { DependencyProbe } from './dependency-probes.js';
import { DEPENDENCY_PROBES, HEALTH_OPTIONS } from './readiness.service.js';

// The real AppModule with controlled probes, over real HTTP on loopback. The
// real probes are covered in dependency-probes.spec.ts and health.int-spec.ts.
const LEAKED_HOST = 'db-7.internal.example';
const LEAKED_SECRET = 'fake_password_do_not_leak';
const PROBE_TIMEOUT_MS = 200;

const capture = new LogCapture();

interface Controls {
  database: 'up' | 'down' | 'hang';
  storage: 'up' | 'down';
  calls: string[];
  signals: AbortSignal[];
  /** While set, the database probe waits for it (to hold a probe in flight). */
  gate: Promise<void> | undefined;
}

const controls: Controls = {
  database: 'up',
  storage: 'up',
  calls: [],
  signals: [],
  gate: undefined,
};

const probes: DependencyProbe[] = [
  {
    name: 'database',
    severity: 'required',
    check: async (signal) => {
      controls.calls.push('database');
      controls.signals.push(signal);
      await controls.gate;
      if (controls.database === 'down') {
        // A driver message that quotes a host and a credential.
        throw new Error(`connect ECONNREFUSED ${LEAKED_HOST}:5432 password=${LEAKED_SECRET}`);
      }
      if (controls.database === 'hang') await new Promise(() => undefined);
    },
  },
  {
    name: 'storage',
    severity: 'degraded',
    check: () => {
      controls.calls.push('storage');
      return controls.storage === 'up'
        ? Promise.resolve()
        : Promise.reject(new Error(`AccessDenied for ${LEAKED_SECRET}`));
    },
  },
];

let app: INestApplication;
let baseUrl: string;

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(ENVIRONMENT)
    .useValue(testEnvironment({ logLevel: 'info' }))
    .overrideProvider(LOG_DESTINATION)
    .useValue(capture)
    .overrideProvider(DEPENDENCY_PROBES)
    .useValue(probes)
    .overrideProvider(HEALTH_OPTIONS)
    .useValue({ probeTimeoutMs: PROBE_TIMEOUT_MS })
    .compile();
  app = moduleRef.createNestApplication({ bufferLogs: true });
  configureHttpApp(app);
  await app.listen(0, '127.0.0.1');
  baseUrl = await app.getUrl();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  controls.database = 'up';
  controls.storage = 'up';
  controls.calls = [];
  controls.signals = [];
  controls.gate = undefined;
  capture.clear();
});

async function get(path: string): Promise<{ status: number; headers: Headers; text: string }> {
  const response = await fetch(`${baseUrl}${path}`);
  return { status: response.status, headers: response.headers, text: await response.text() };
}

describe('GET /health/live', () => {
  it('answers 200 without touching any dependency, even with the database down', async () => {
    controls.database = 'down';
    const reply = await get('/health/live');
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.text)).toEqual({ status: 'ok' });
    expect(reply.headers.get('cache-control')).toBe('no-store');
    expect(controls.calls).toEqual([]);
  });
});

describe('GET /health/ready', () => {
  it('is 200 ready when every dependency is up', async () => {
    const reply = await get('/health/ready');
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.text)).toEqual({
      status: 'ready',
      checks: { database: 'up', storage: 'up' },
    });
    expect(reply.headers.get('cache-control')).toBe('no-store');
  });

  it('is 503 not_ready when a required dependency is down, while live stays 200', async () => {
    controls.database = 'down';
    const ready = await get('/health/ready');
    expect(ready.status).toBe(503);
    expect(JSON.parse(ready.text)).toEqual({
      status: 'not_ready',
      checks: { database: 'down', storage: 'up' },
    });
    expect((await get('/health/live')).status).toBe(200);
  });

  it('is 200 degraded when only a degraded-only dependency is down', async () => {
    controls.storage = 'down';
    const reply = await get('/health/ready');
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.text)).toEqual({
      status: 'degraded',
      checks: { database: 'up', storage: 'down' },
    });
  });

  it('treats a dependency that does not answer in time as down, and aborts it', async () => {
    controls.database = 'hang';
    const startedAt = Date.now();
    const reply = await get('/health/ready');
    expect(reply.status).toBe(503);
    expect(JSON.parse(reply.text)).toMatchObject({ checks: { database: 'down' } });
    expect(Date.now() - startedAt).toBeLessThan(PROBE_TIMEOUT_MS + 1_500);
    expect(controls.signals[0]?.aborted).toBe(true);
  });

  it('recovers on the next request after a failure', async () => {
    controls.database = 'down';
    expect((await get('/health/ready')).status).toBe(503);
    controls.database = 'up';
    expect((await get('/health/ready')).status).toBe(200);
  });

  it('shares one probe among concurrent requests, then probes again', async () => {
    let release: () => void = () => undefined;
    controls.gate = new Promise<void>((resolve) => (release = resolve));
    const replies = Promise.all(Array.from({ length: 5 }, () => get('/health/ready')));
    // Wait until the shared probe is in flight, then let the others join it.
    while (!controls.calls.includes('database')) await new Promise((r) => setImmediate(r));
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    for (const reply of await replies) expect(reply.status).toBe(200);
    expect(controls.calls.filter((call) => call === 'database')).toHaveLength(1);

    controls.gate = undefined;
    await get('/health/ready');
    expect(controls.calls.filter((call) => call === 'database')).toHaveLength(2);
  });

  it('never exposes a host, credential or provider message, in the body or the logs', async () => {
    controls.database = 'down';
    controls.storage = 'down';
    const reply = await get('/health/ready');
    expect(reply.text).toBe(
      JSON.stringify({ status: 'not_ready', checks: { database: 'down', storage: 'down' } }),
    );
    await capture.waitFor((entry) => entry.msg === 'Dependency check failed');
    for (const text of [reply.text, capture.raw()]) {
      expect(text).not.toContain(LEAKED_HOST);
      expect(text).not.toContain(LEAKED_SECRET);
      expect(text).not.toContain('ECONNREFUSED');
    }
  });

  it('logs a failed check through the structured logger with the request ID', async () => {
    controls.database = 'down';
    const response = await fetch(`${baseUrl}/health/ready`);
    await response.text();
    const requestId = response.headers.get(REQUEST_ID_HEADER);
    expect(requestId).not.toBeNull();
    const failed = await capture.waitFor((entry) => entry.msg === 'Dependency check failed');
    expect(failed).toMatchObject({
      level: 'warn',
      dependency: 'database',
      severity: 'required',
      errorName: 'Error',
      requestId,
    });
    const completion = await capture.waitFor(
      (entry) => entry.requestId === requestId && entry.responseTime !== undefined,
    );
    expect(completion).toMatchObject({ res: { statusCode: 503 } });
  });
});
