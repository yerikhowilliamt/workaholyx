import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { performance } from 'node:perf_hooks';
import { Test } from '@nestjs/testing';
import { AppConfig, parseEnvironment } from '../../src/common/config/config.module';
import { CONFIGURED_VALUES } from '../../src/common/config/configured-values';
import {
  DATABASE_CONNECTION_TIMEOUT_MS,
  PrismaService,
} from '../../src/common/database/prisma.service';
import { ApiLogger, createJsonLogger } from '../../src/common/logging/logger.module';

// The connection timer may fire about a millisecond early; a refused connection fails within
// milliseconds and never reaches the server, so the bound and the accepted socket together show
// that the timeout ended the attempt.
const LOWER_BOUND_MS = DATABASE_CONNECTION_TIMEOUT_MS - 100;
// Prisma's first query also loads its query compiler; a retry would take a second timeout.
const UPPER_BOUND_MS = DATABASE_CONNECTION_TIMEOUT_MS + 2_000;

// Obviously fake credentials; none of these parts may appear in the error or the log.
const FAKE_PARTS = ['fake-user', 'fake-password', 'fake_database', 'postgresql://'];

/** A TCP server that accepts every connection and never answers. */
interface SilentServer {
  readonly port: number;
  readonly sockets: Socket[];
  close(): Promise<void>;
}

async function startSilentServer(): Promise<SilentServer> {
  const sockets: Socket[] = [];
  const server: Server = createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    sockets,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    },
  };
}

let silent: SilentServer;

beforeEach(async () => {
  silent = await startSilentServer();
});

afterEach(async () => {
  await silent.close();
});

it('fails to start with the timeout reason when the database never answers', async () => {
  const transcript: string[] = [];
  const logger = new ApiLogger(
    createJsonLogger({ write: (line: string) => transcript.push(line) }),
  );
  const url = `postgresql://fake-user:fake-password@127.0.0.1:${String(silent.port)}/fake_database`;
  const config = new AppConfig(
    parseEnvironment({ ...process.env, DATABASE_URL: url }),
    CONFIGURED_VALUES,
  );
  const module = await Test.createTestingModule({
    providers: [PrismaService, { provide: AppConfig, useValue: config }],
  }).compile();
  module.useLogger(logger);

  const started = performance.now();
  const failure: unknown = await module.init().then(
    () => new Error('PrismaService started'),
    (error: unknown) => error,
  );
  const elapsed = performance.now() - started;
  // Not module.close(): it awaits the failed initialization again and rethrows its error.
  await module.get(PrismaService).$disconnect();

  expect(failure).toBeInstanceOf(Error);
  const message = (failure as Error).message;
  expect(message).toBe(
    'Cannot connect to the database: Connection terminated due to connection timeout',
  );
  expect(silent.sockets.length).toBeGreaterThanOrEqual(1);
  expect(elapsed).toBeGreaterThanOrEqual(LOWER_BOUND_MS);
  expect(elapsed).toBeLessThanOrEqual(UPPER_BOUND_MS);

  const log = transcript.join('');
  // ApiLogger redacts the text of a Nest Logger error; the line itself is written.
  expect(log).toContain('"context":"PrismaService"');
  for (const part of FAKE_PARTS) {
    expect(message).not.toContain(part);
    expect(log).not.toContain(part);
  }
});
