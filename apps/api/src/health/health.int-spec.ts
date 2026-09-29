import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppModule } from '../app.module.js';
import { ENVIRONMENT } from '../config/config.module.js';
import type { StorageEnvironment } from '../config/environment.js';
import { CONNECTION_TIMEOUT_MS } from '../database/database.module.js';
import { configureHttpApp } from '../http/configure-http-app.js';
import { LOG_DESTINATION } from '../logging/logging.module.js';
import { testEnvironment } from '../testing/environment.js';
import {
  databaseUrlThrough,
  minioStorageThrough,
  realDatabaseAddress,
  realMinioPort,
} from '../testing/integration/service-endpoints.js';
import { startBlackholeServer, TcpProxy } from '../testing/integration/tcp-proxy.js';
import { LogCapture } from '../testing/logging/log-capture.js';
import { HEALTH_OPTIONS } from './readiness.service.js';

// Real PostgreSQL and MinIO from Compose, each behind a TcpProxy so a test can
// "stop" one for this app only (System Design §9.2: real database, fault
// injection for external effects). Every other worker keeps its own connection.
const PROBE_TIMEOUT_MS = 1_000;
const capture = new LogCapture();

const postgres = new TcpProxy(realDatabaseAddress().host, realDatabaseAddress().port);
const minio = new TcpProxy('127.0.0.1', realMinioPort());
let app: INestApplication | undefined;
let baseUrl: string;

async function startApp(databasePort: number, storage: StorageEnvironment): Promise<void> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(ENVIRONMENT)
    .useValue(testEnvironment({ databaseUrl: databaseUrlThrough(databasePort), storage }))
    .overrideProvider(LOG_DESTINATION)
    .useValue(capture)
    .overrideProvider(HEALTH_OPTIONS)
    .useValue({ probeTimeoutMs: PROBE_TIMEOUT_MS })
    .compile();
  app = moduleRef.createNestApplication({ bufferLogs: true });
  configureHttpApp(app);
  await app.listen(0, '127.0.0.1');
  baseUrl = await app.getUrl();
}

async function get(path: string): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${baseUrl}${path}`);
  return { status: response.status, body: await response.json() };
}

beforeAll(async () => {
  await postgres.start();
  await minio.start();
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  capture.clear();
});

afterAll(async () => {
  await postgres.stop();
  await minio.stop();
});

describe('health endpoints against real PostgreSQL and MinIO', () => {
  it('reports ready when both answer', async () => {
    await startApp(postgres.port, minioStorageThrough(minio.port));
    expect(await get('/health/ready')).toEqual({
      status: 200,
      body: { status: 'ready', checks: { database: 'up', storage: 'up' } },
    });
  });

  it('reports not ready while PostgreSQL is stopped, keeps live up, and recovers when it starts', async () => {
    await startApp(postgres.port, minioStorageThrough(minio.port));
    expect((await get('/health/ready')).status).toBe(200);

    await postgres.stop();
    expect(await get('/health/ready')).toEqual({
      status: 503,
      body: { status: 'not_ready', checks: { database: 'down', storage: 'up' } },
    });
    expect(await get('/health/live')).toEqual({ status: 200, body: { status: 'ok' } });

    await postgres.start();
    expect(await get('/health/ready')).toEqual({
      status: 200,
      body: { status: 'ready', checks: { database: 'up', storage: 'up' } },
    });
  });

  it('reports not ready, within the timeout, when PostgreSQL accepts connections but never answers, and still shuts down', async () => {
    const blackhole = await startBlackholeServer();
    try {
      await startApp(blackhole.port, minioStorageThrough(minio.port));
      const startedAt = Date.now();
      expect(await get('/health/ready')).toEqual({
        status: 503,
        body: { status: 'not_ready', checks: { database: 'down', storage: 'up' } },
      });
      expect(Date.now() - startedAt).toBeLessThan(PROBE_TIMEOUT_MS + 2_000);
      expect((await get('/health/live')).status).toBe(200);

      // The pending connection attempt must not block process shutdown.
      const closingAt = Date.now();
      await app?.close();
      app = undefined;
      expect(Date.now() - closingAt).toBeLessThan(CONNECTION_TIMEOUT_MS + 2_000);
    } finally {
      await app?.close();
      app = undefined;
      await blackhole.close();
    }
  }, 20_000);

  it('reports degraded, not unavailable, while S3 is stopped', async () => {
    await startApp(postgres.port, minioStorageThrough(minio.port));
    await minio.stop();
    try {
      expect(await get('/health/ready')).toEqual({
        status: 200,
        body: { status: 'degraded', checks: { database: 'up', storage: 'down' } },
      });
    } finally {
      await minio.start();
    }
    expect((await get('/health/ready')).status).toBe(200);
    expect(await get('/health/ready')).toMatchObject({
      body: { status: 'ready' },
    });
  });

  it('reports degraded when the attachments bucket does not exist', async () => {
    await startApp(postgres.port, minioStorageThrough(minio.port, 'workaholyx-no-such-bucket'));
    expect(await get('/health/ready')).toEqual({
      status: 200,
      body: { status: 'degraded', checks: { database: 'up', storage: 'down' } },
    });
  });
});
