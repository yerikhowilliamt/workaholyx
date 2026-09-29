import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { Logger } from '@nestjs/common';

import type { ReadinessReport } from '../health/readiness.js';
import type { ReadinessService } from '../health/readiness.service.js';
import { testEnvironment } from '../testing/environment.js';
import { isWorkerHealthy, type WorkerReadinessFile } from './worker-health.js';
import { WorkerReadiness } from './worker-readiness.js';

const READY: ReadinessReport = { status: 'ready', checks: { database: 'up', storage: 'up' } };
const NOT_READY: ReadinessReport = {
  status: 'not_ready',
  checks: { database: 'down', storage: 'up' },
};

let directory: string;
let workers: WorkerReadiness[] = [];

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'workaholyx-worker-readiness-'));
});

afterEach(async () => {
  for (const worker of workers) await worker.onApplicationShutdown();
  workers = [];
  jest.restoreAllMocks();
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

function create(file: string, check: () => Promise<ReadinessReport>): WorkerReadiness {
  const readiness = { check } as unknown as ReadinessService;
  const worker = new WorkerReadiness(readiness, testEnvironment({ workerReadinessFile: file }));
  workers.push(worker);
  return worker;
}

async function read(file: string): Promise<WorkerReadinessFile> {
  return JSON.parse(await readFile(file, 'utf8')) as WorkerReadinessFile;
}

async function until(condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('condition not met within 3 s');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const exists = (file: string): Promise<boolean> =>
  stat(file).then(
    () => true,
    () => false,
  );

describe('WorkerReadiness', () => {
  it('writes the readiness report and a check time that the healthcheck accepts', async () => {
    const file = join(directory, 'ready.json');
    create(file, () => Promise.resolve(READY)).start();
    await until(() => exists(file));
    const content = await read(file);
    expect(content).toMatchObject(READY);
    expect(Object.keys(content).sort()).toEqual(['checkedAt', 'checks', 'status']);
    expect(isWorkerHealthy(JSON.stringify(content), Date.now())).toBe(true);
  });

  it('writes not_ready when a required dependency is down, and the healthcheck rejects it', async () => {
    const file = join(directory, 'not-ready.json');
    create(file, () => Promise.resolve(NOT_READY)).start();
    await until(() => exists(file));
    expect((await read(file)).status).toBe('not_ready');
    expect(isWorkerHealthy(await readFile(file, 'utf8'), Date.now())).toBe(false);
  });

  it('removes a file left by an earlier process before the first check finishes', async () => {
    const file = join(directory, 'stale.json');
    await writeFile(file, JSON.stringify({ ...READY, checkedAt: new Date().toISOString() }));
    let release: (report: ReadinessReport) => void = () => undefined;
    create(file, () => new Promise<ReadinessReport>((resolve) => (release = resolve))).start();
    await until(async () => !(await exists(file)));
    release(NOT_READY);
    await until(() => exists(file));
    expect((await read(file)).status).toBe('not_ready');
  });

  it('rewrites the file every interval, following the dependency state', async () => {
    const file = join(directory, 'interval.json');
    let report = READY;
    create(file, () => Promise.resolve(report)).start(20);
    await until(async () => (await exists(file)) && (await read(file)).status === 'ready');
    const first = (await read(file)).checkedAt;
    report = NOT_READY;
    await until(async () => (await read(file)).status === 'not_ready');
    expect((await read(file)).checkedAt >= first).toBe(true);
  });

  it('removes the file on shutdown and stops writing', async () => {
    const file = join(directory, 'shutdown.json');
    const worker = create(file, () => Promise.resolve(READY));
    worker.start(20);
    await until(() => exists(file));
    await worker.onApplicationShutdown();
    expect(await exists(file)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(await exists(file)).toBe(false);
  });

  it('logs a write failure without throwing and keeps trying', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    // A regular file where a directory is needed: the write cannot succeed.
    const blocker = join(directory, 'blocker');
    await writeFile(blocker, '');
    create(join(blocker, 'nested', 'ready.json'), () => Promise.resolve(READY)).start(20);
    await until(() => Promise.resolve(error.mock.calls.length >= 2));
    expect(error).toHaveBeenCalledWith(
      { errorName: expect.any(String) },
      'Could not write the worker readiness file',
    );
  });
});
