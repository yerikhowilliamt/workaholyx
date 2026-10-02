import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { Test } from '@nestjs/testing';

import { ConfigModule, ENVIRONMENT } from '../config/config.module.js';
import { CONNECTION_TIMEOUT_MS, DatabaseModule } from '../database/database.module.js';
import { ReadinessModule } from '../health/readiness.module.js';
import { HEALTH_OPTIONS } from '../health/readiness.service.js';
import { StorageModule } from '../storage/storage.module.js';
import { testEnvironment, testEnvironmentVariables } from '../testing/environment.js';
import {
  databaseUrlThrough,
  minioStorageThrough,
  realDatabaseAddress,
  realMinioPort,
} from '../testing/integration/service-endpoints.js';
import { startBlackholeServer, TcpProxy } from '../testing/integration/tcp-proxy.js';
import { WorkerReadiness } from './worker-readiness.js';

// The worker's readiness file against real PostgreSQL and MinIO, read by the
// real healthcheck script exactly as a container healthcheck runs it.
// `test:integration` builds dist/ first.
const DIST = fileURLToPath(new URL('../../dist/', import.meta.url));
const INTERVAL_MS = 50;

const postgres = new TcpProxy(realDatabaseAddress().host, realDatabaseAddress().port);
const minio = new TcpProxy('127.0.0.1', realMinioPort());
let directory: string;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'workaholyx-worker-int-'));
  await postgres.start();
  await minio.start();
});

afterEach(async () => {
  if (!postgres.listening) await postgres.start();
});

afterAll(async () => {
  await postgres.stop();
  await minio.stop();
  await rm(directory, { recursive: true, force: true });
});

function healthcheck(file: string): number | null {
  return spawnSync(process.execPath, [`${DIST}worker-healthcheck.js`], {
    env: { PATH: process.env.PATH, WORKER_READINESS_FILE: file },
  }).status;
}

/**
 * The healthcheck as a developer runs it when the path is only in an env file
 * (`node --env-file=... dist/worker-healthcheck.js`), or bare when `envFile` is
 * undefined: the process environment then has no WORKER_READINESS_FILE at all.
 */
function healthcheckWithEnvFile(envFile: string | undefined): number | null {
  const flags = envFile === undefined ? [] : [`--env-file=${envFile}`];
  return spawnSync(process.execPath, [...flags, `${DIST}worker-healthcheck.js`], {
    env: { PATH: process.env.PATH },
  }).status;
}

const statusOf = async (file: string): Promise<string | undefined> => {
  try {
    return (JSON.parse(await readFile(file, 'utf8')) as { status: string }).status;
  } catch {
    return undefined;
  }
};

async function untilStatus(file: string, status: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while ((await statusOf(file)) !== status) {
    if (Date.now() > deadline) throw new Error(`file never reached "${status}"`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const exists = (file: string): Promise<boolean> =>
  stat(file).then(
    () => true,
    () => false,
  );

describe('worker readiness file with real dependencies', () => {
  it('follows PostgreSQL: ready, not_ready while it is stopped, ready again', async () => {
    const file = join(directory, 'follow.json');
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule, DatabaseModule, StorageModule, ReadinessModule],
      providers: [WorkerReadiness],
    })
      .overrideProvider(ENVIRONMENT)
      .useValue(
        testEnvironment({
          databaseUrl: databaseUrlThrough(postgres.port),
          storage: minioStorageThrough(minio.port),
          workerReadinessFile: file,
        }),
      )
      .overrideProvider(HEALTH_OPTIONS)
      .useValue({ probeTimeoutMs: 1_000 })
      .compile();
    await moduleRef.init();
    try {
      moduleRef.get(WorkerReadiness).start(INTERVAL_MS);

      await untilStatus(file, 'ready');
      expect(healthcheck(file)).toBe(0);

      await postgres.stop();
      await untilStatus(file, 'not_ready');
      expect(healthcheck(file)).toBe(1);

      await postgres.start();
      await untilStatus(file, 'ready');
      expect(healthcheck(file)).toBe(0);
    } finally {
      await moduleRef.close();
    }
    expect(await exists(file)).toBe(false);
  });
});

describe('dist/worker.js as a real process', () => {
  /**
   * `file` goes in the process environment, or, with `viaEnvFile`, only in an
   * env file passed with `--env-file` (how `pnpm start:worker` loads `.env`).
   */
  async function runWorker(
    databaseUrl: string,
    file: string,
    viaEnvFile?: string,
  ): Promise<ChildProcess> {
    const storage = minioStorageThrough(minio.port);
    if (viaEnvFile !== undefined) await writeFile(viaEnvFile, `WORKER_READINESS_FILE=${file}\n`);
    const child = spawn(
      process.execPath,
      [...(viaEnvFile === undefined ? [] : [`--env-file=${viaEnvFile}`]), `${DIST}worker.js`],
      {
        env: {
          PATH: process.env.PATH,
          NO_COLOR: '1',
          DATABASE_URL: databaseUrl,
          S3_BUCKET_ATTACHMENTS: storage.bucket,
          S3_ENDPOINT: `http://127.0.0.1:${String(minio.port)}`,
          S3_FORCE_PATH_STYLE: 'true',
          S3_ACCESS_KEY_ID: storage.credentials?.accessKeyId ?? '',
          S3_SECRET_ACCESS_KEY: storage.credentials?.secretAccessKey ?? '',
          ...testEnvironmentVariables(),
          ...(viaEnvFile === undefined ? { WORKER_READINESS_FILE: file } : {}),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    child.stdout.resume();
    child.stderr.resume();
    return child;
  }

  async function stopWorker(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
  }

  it('publishes ready, passes the healthcheck, and removes the file on SIGTERM', async () => {
    const file = join(directory, 'process-ready.json');
    const child = await runWorker(databaseUrlThrough(postgres.port), file);
    try {
      await untilStatus(file, 'ready');
      expect(healthcheck(file)).toBe(0);
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
      expect(await exists(file)).toBe(false);
      expect(healthcheck(file)).toBe(1);
    } finally {
      child.kill('SIGKILL');
    }
  }, 30_000);

  it('publishes not_ready and fails the healthcheck while PostgreSQL is stopped', async () => {
    const file = join(directory, 'process-down.json');
    await postgres.stop();
    const child = await runWorker(databaseUrlThrough(postgres.port), file);
    try {
      await untilStatus(file, 'not_ready');
      expect(healthcheck(file)).toBe(1);
    } finally {
      await stopWorker(child);
    }
  }, 30_000);

  it('reaches ready once PostgreSQL starts, when the worker was started while it was down', async () => {
    const file = join(directory, 'process-late.json');
    await postgres.stop();
    const child = await runWorker(databaseUrlThrough(postgres.port), file);
    try {
      await untilStatus(file, 'not_ready');
      await postgres.start();
      // The worker rewrites the file every 15 seconds.
      await untilStatus(file, 'ready', 25_000);
      expect(healthcheck(file)).toBe(0);
    } finally {
      await stopWorker(child);
    }
  }, 60_000);

  it('exits on SIGTERM within the connection timeout while PostgreSQL accepts connections but never answers', async () => {
    const file = join(directory, 'process-hung.json');
    const blackhole = await startBlackholeServer();
    const child = await runWorker(databaseUrlThrough(blackhole.port), file);
    try {
      await untilStatus(file, 'not_ready');
      const closingAt = Date.now();
      await stopWorker(child);
      expect(Date.now() - closingAt).toBeLessThan(CONNECTION_TIMEOUT_MS + 2_000);
      expect(await exists(file)).toBe(false);
    } finally {
      child.kill('SIGKILL');
      await blackhole.close();
    }
  }, 30_000);

  it('finds the same readiness file as the worker when the path is only in an env file', async () => {
    const file = join(directory, 'process-envfile.json');
    const envFile = join(directory, 'worker.env');
    const child = await runWorker(databaseUrlThrough(postgres.port), file, envFile);
    try {
      await untilStatus(file, 'ready');
      expect(healthcheckWithEnvFile(envFile)).toBe(0);
      // Without the same env the healthcheck looks at the default path: the
      // documented command has to carry the env file.
      expect(healthcheckWithEnvFile(undefined)).toBe(1);
    } finally {
      await stopWorker(child);
    }
  }, 30_000);
});
