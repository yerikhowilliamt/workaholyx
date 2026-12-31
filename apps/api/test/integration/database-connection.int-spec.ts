import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { performance } from 'node:perf_hooks';
import { Test } from '@nestjs/testing';
import { AppConfig, parseEnvironment } from '../../src/common/config/config.module';
import { CONFIGURED_VALUES } from '../../src/common/config/configured-values';
import {
  DATABASE_CONNECTION_TIMEOUT_MS,
  PrismaService,
} from '../../src/common/database/prisma.service';
import { ApiLogger, createJsonLogger, StartupError } from '../../src/common/logging/logger.module';

// The connection timer may fire about a millisecond early; a refused connection fails within
// milliseconds and never reaches the server, so the bound and the accepted socket together show
// that the timeout ended the attempt.
const LOWER_BOUND_MS = DATABASE_CONNECTION_TIMEOUT_MS - 100;
// Counted from a timer of the same length, set when the connection is accepted: a stall of the
// process delays both. A retry would take a second timeout.
const LATE_BOUND_MS = 2_000;

// Obviously fake credentials; none of these parts may appear in the error or the log.
const FAKE_PARTS = ['fake-user', 'fake-password', 'fake_database', 'postgresql://'];

/** A TCP server that accepts every connection and never answers. */
interface SilentServer {
  readonly port: number;
  readonly sockets: Socket[];
  /** When a timer of the connection timeout, set at the first connection, fired (`performance.now()`). */
  firstTimeout: Promise<number> | undefined;
  close(): Promise<void>;
}

async function startSilentServer(): Promise<SilentServer> {
  const sockets: Socket[] = [];
  const server: Server = createServer((socket) => {
    silentServer.firstTimeout ??= new Promise((resolve) => {
      setTimeout(() => {
        resolve(performance.now());
      }, DATABASE_CONNECTION_TIMEOUT_MS);
    });
    sockets.push(socket);
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const silentServer: SilentServer = {
    port: (server.address() as AddressInfo).port,
    sockets,
    firstTimeout: undefined,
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
  return silentServer;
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
  const ended = performance.now();
  // Not module.close(): it awaits the failed initialization again and rethrows its error.
  await module.get(PrismaService).$disconnect();

  // The class is what lets the logger print the message (see the log assertions below).
  expect(failure).toBeInstanceOf(StartupError);
  const message = (failure as Error).message;
  expect(message).toBe(
    'Cannot connect to the database: Connection terminated due to connection timeout',
  );
  expect(silent.sockets.length).toBeGreaterThanOrEqual(1);
  // From the start, not from the accepted connection: a stall can delay seeing that connection.
  expect(ended - started).toBeGreaterThanOrEqual(LOWER_BOUND_MS);
  const late = ended - ((await silent.firstTimeout) ?? started);
  // `late` and `sockets` are on both sides, so only the bound is asserted; a failure prints
  // the socket count, which tells a second connection attempt from one slow attempt under load.
  const sockets = silent.sockets.length;
  expect({ withinBound: late <= LATE_BOUND_MS, late, sockets }).toEqual({
    withinBound: true,
    late,
    sockets,
  });

  const log = transcript.join('');
  // The operator sees the reason on the line PrismaService writes; the cause stays out.
  const lines = transcript.map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(lines).toEqual([
    expect.objectContaining({
      level: 50,
      context: 'PrismaService',
      problem: message,
      msg: 'startup.failed',
    }),
  ]);
  expect(lines[0]).not.toHaveProperty('error');
  for (const part of FAKE_PARTS) {
    expect(message).not.toContain(part);
    expect(log).not.toContain(part);
  }
});

// A Prisma-shaped message: several lines, the driver's one line inside the marker.
const PRISMA_MESSAGE = [
  'Invalid `prisma.$queryRaw()` invocation:',
  '',
  "Can't reach database server. Message: `Can't reach database server at 127.0.0.1:1`",
].join('\n');

it.each([
  [
    'the driver line inside the marker',
    new Error(PRISMA_MESSAGE),
    "Can't reach database server at 127.0.0.1:1",
  ],
  [
    'multi-line text without the driver marker',
    new Error('first line\nfake-user:fake-password'),
    'unknown reason',
  ],
  [
    'a marker whose text breaks the line',
    new Error('Message: `first line\nfake-user:fake-password`'),
    'unknown reason',
  ],
  [
    'a rejection that is not an Error',
    'postgresql://fake-user:fake-password@fake_database',
    'unknown reason',
  ],
])('prints only the reason it may for %s', async (_case, rejection: unknown, reason: string) => {
  const transcript: string[] = [];
  const logger = new ApiLogger(
    createJsonLogger({ write: (line: string) => transcript.push(line) }),
  );
  const config = new AppConfig(parseEnvironment(process.env), CONFIGURED_VALUES);
  const module = await Test.createTestingModule({
    providers: [PrismaService, { provide: AppConfig, useValue: config }],
  }).compile();
  module.useLogger(logger);
  const prisma = module.get(PrismaService);
  jest.spyOn(prisma, '$connect').mockRejectedValue(rejection);

  const failure: unknown = await module.init().then(
    () => new Error('PrismaService started'),
    (error: unknown) => error,
  );
  await prisma.$disconnect();

  expect(failure).toBeInstanceOf(StartupError);
  expect((failure as Error).message).toBe(`Cannot connect to the database: ${reason}`);
  for (const part of FAKE_PARTS) expect(transcript.join('')).not.toContain(part);
});
