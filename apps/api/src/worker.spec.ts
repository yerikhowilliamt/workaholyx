import { type INestApplicationContext } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { AppConfig } from './common/config/config.module';
import { PrismaService } from './common/database/prisma.service';
import { createWorkerContext } from './worker.module';

// Obviously fake; no real database is contacted by these tests. PrismaService's connection
// check is stubbed below; connecting for real is verified against PostgreSQL, not here.
const FAKE_DATABASE_URL = 'postgresql://test-user:fake-password-not-secret@127.0.0.1:55432/test';

/** Open TCP servers (listening sockets) in this process. */
function tcpServerCount(): number {
  return process.getActiveResourcesInfo().filter((name) => name === 'TCPServerWrap').length;
}

let savedEnv: NodeJS.ProcessEnv;
let prismaInit: jest.SpiedFunction<PrismaService['onModuleInit']>;

beforeEach(() => {
  savedEnv = process.env;
  process.env = { ...savedEnv, DATABASE_URL: FAKE_DATABASE_URL };
  prismaInit = jest.spyOn(PrismaService.prototype, 'onModuleInit').mockResolvedValue(undefined);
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

    await expect(worker.close()).resolves.toBeUndefined();
    expect(tcpServerCount()).toBe(serversBefore);
  });

  it('fails to boot with a message naming a missing required variable', async () => {
    delete process.env.DATABASE_URL;

    await expect(createWorkerContext({ logger: false, abortOnError: false })).rejects.toThrow(
      'Invalid environment: DATABASE_URL (missing)',
    );
  });
});
