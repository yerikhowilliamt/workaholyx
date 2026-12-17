import { type INestApplicationContext } from '@nestjs/common';
import { HttpAdapterHost, NestFactory } from '@nestjs/core';
import { AppConfig } from './common/config/config.module';
import { PrismaService } from './common/database/prisma.service';
import { WorkerReadiness } from './common/health/worker-readiness';
import {
  ApiLogger,
  createJsonLogger,
  WORKER_SERVICE,
  workerLogger,
} from './common/logging/logger.module';
import { createWorkerContext, WorkerModule } from './worker.module';

// Obviously fake; no real database is contacted by these tests. PrismaService's connection
// check is stubbed below; connecting for real is verified against PostgreSQL, not here.
const FAKE_DATABASE_URL = 'postgresql://test-user:fake-password-not-secret@127.0.0.1:55432/test';
// Required by the validated environment; no storage is contacted by these tests.
const FAKE_S3_ENV = {
  S3_REGION: 'us-east-1',
  S3_BUCKET_ATTACHMENTS: 'fake-attachments-bucket',
  S3_BUCKET_OPERATIONS: 'fake-operations-bucket',
};
// Required by the validated environment; the key is base64url of readable fake text.
const FAKE_IDENTITY_ENV = {
  PUBLIC_ORIGIN: 'https://app.example.test',
  EMAILED_TOKEN_KEYS: `1:${Buffer.from('workaholyx-fake-token-key-1-not-a-secret').toString('base64url')}`,
};

/** Open TCP servers (listening sockets) in this process. */
function tcpServerCount(): number {
  return process.getActiveResourcesInfo().filter((name) => name === 'TCPServerWrap').length;
}

let savedEnv: NodeJS.ProcessEnv;
let prismaInit: jest.SpiedFunction<PrismaService['onModuleInit']>;
let readinessBootstrap: jest.SpiedFunction<WorkerReadiness['onApplicationBootstrap']>;

beforeEach(() => {
  savedEnv = process.env;
  process.env = {
    ...savedEnv,
    DATABASE_URL: FAKE_DATABASE_URL,
    ...FAKE_S3_ENV,
    ...FAKE_IDENTITY_ENV,
  };
  prismaInit = jest.spyOn(PrismaService.prototype, 'onModuleInit').mockResolvedValue(undefined);
  // The readiness checks reach the database and storage; they are verified against the real
  // services in worker-readiness.int-spec.ts, so no dependency is contacted here.
  readinessBootstrap = jest
    .spyOn(WorkerReadiness.prototype, 'onApplicationBootstrap')
    .mockResolvedValue(undefined);
});

afterEach(() => {
  process.env = savedEnv;
  jest.restoreAllMocks();
});

describe('worker context', () => {
  it('boots without an HTTP server and closes cleanly', async () => {
    const serversBefore = tcpServerCount();
    const worker: INestApplicationContext = await createWorkerContext({ logger: false });

    // No HTTP adapter was registered, and the context has no HTTP surface at all.
    expect(worker.get(HttpAdapterHost).httpAdapter).toBeNull();
    expect('getHttpServer' in worker).toBe(false);
    expect('listen' in worker).toBe(false);
    expect(tcpServerCount()).toBe(serversBefore);

    // ConfigModule is imported: the validated environment is injectable.
    expect(worker.get(AppConfig).env.databaseUrl).toBe(FAKE_DATABASE_URL);
    // DatabaseModule is imported: the Prisma client is injectable and its init hook ran.
    // PrismaClient's constructor returns a proxy that hides the prototype chain, so
    // instanceof is false even for a real PrismaService; compare the constructor instead.
    expect(worker.get(PrismaService).constructor).toBe(PrismaService);
    expect(prismaInit).toHaveBeenCalledTimes(1);
    // WorkerReadiness is registered and started with the context.
    expect(worker.get(WorkerReadiness).constructor).toBe(WorkerReadiness);
    expect(readinessBootstrap).toHaveBeenCalledTimes(1);

    await expect(worker.close()).resolves.toBeUndefined();
    expect(tcpServerCount()).toBe(serversBefore);
  });

  it('fails to boot with a message naming a missing required variable', async () => {
    delete process.env.DATABASE_URL;

    await expect(createWorkerContext({ logger: false, abortOnError: false })).rejects.toThrow(
      'Invalid environment: DATABASE_URL (missing)',
    );
  });

  // P10: no purge may run without a place for its journal, so a worker without the operations
  // bucket must not start at all.
  it('fails to boot without S3_BUCKET_OPERATIONS, naming the variable', async () => {
    delete process.env.S3_BUCKET_OPERATIONS;

    await expect(createWorkerContext({ logger: false, abortOnError: false })).rejects.toThrow(
      'Invalid environment: S3_BUCKET_OPERATIONS (missing)',
    );
  });
});

describe('worker logging', () => {
  it('uses the shared worker logger unless the caller supplies another', async () => {
    const context = {} as INestApplicationContext;
    const create = jest.spyOn(NestFactory, 'createApplicationContext').mockResolvedValue(context);

    await createWorkerContext();
    await createWorkerContext({ logger: false });

    expect(create).toHaveBeenNthCalledWith(1, WorkerModule, { logger: workerLogger });
    expect(create).toHaveBeenNthCalledWith(2, WorkerModule, { logger: false });
    expect(workerLogger).toBeInstanceOf(ApiLogger);
  });

  it('writes JSON with the worker label and the shared redaction', () => {
    const output: string[] = [];
    const logger = new ApiLogger(
      createJsonLogger({ write: (line: string) => output.push(line) }, WORKER_SERVICE),
    );

    logger.write('info', { event: 'worker.test', token: 'fake-token-value' }, 'Worker line');

    expect(output).toHaveLength(1);
    expect(JSON.parse(output[0] ?? '')).toMatchObject({
      level: 30,
      service: 'workaholyx-worker',
      event: 'worker.test',
      token: '[REDACTED]',
      msg: 'Worker line',
    });
    expect(output[0]).not.toContain('fake-token-value');
  });

  it('keeps the API label for the API logger', () => {
    const output: string[] = [];
    new ApiLogger(createJsonLogger({ write: (line: string) => output.push(line) })).write(
      'info',
      {},
      'Api line',
    );
    expect(JSON.parse(output[0] ?? '')).toMatchObject({ service: 'workaholyx-api' });
  });
});
