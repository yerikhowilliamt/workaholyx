// Storage fault injection (System Design §9.2 "storage/provider fault injection", §5.2): the
// application's S3 client is pointed at a local stub server that answers every request with a
// 500, never answers, or sends a body slowly, and the storage adapter and the upload attempt are
// run against it. Every failure is one StorageUnavailable within the call's time limit; an upload
// whose object could not be written leaves no attempt row. The time limits are shortened for the
// run through their provider; their real values are checked on their own.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { errorEnvelopeSchema } from '@workaholyx/contracts';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import {
  DEFAULT_STORAGE_TIME_LIMITS,
  STORAGE_TIME_LIMITS,
  StorageService,
  StorageUnavailable,
} from '../../src/common/storage/storage.service';
import { UploadAttemptsService } from '../../src/modules/discussion/upload-attempts.service';
import { insertBoard } from '../support/fixtures';
import {
  appGet,
  as,
  expectError,
  fixtureClient,
  ownedWorkspace,
  recordSecret,
  setupGovernanceApp,
  testDb,
  uniqueBoardName,
  workspaceActorIn,
} from '../support/governance-app';

const LIMIT_MS = 300;
/** A call that ends after its limit must still end well before this. */
const SLACK_MS = 2_000;

type Mode = 'fail' | 'silent' | 'slow-body';

interface Stub {
  mode: Mode;
  readonly requests: string[];
  url: string;
}

const stub: Stub = { mode: 'fail', requests: [], url: '' };
let server: Server | undefined;
const sockets = new Set<Socket>();

// Started before the application, which reads the stub's address when it starts.
beforeAll(async () => {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    stub.requests.push(req.method ?? '');
    req.resume();
    if (stub.mode === 'fail') {
      res.writeHead(500, { 'Content-Type': 'application/xml' });
      res.end(
        '<?xml version="1.0" encoding="UTF-8"?><Error><Code>InternalError</Code>' +
          '<Message>stub provider message</Message></Error>',
      );
    } else if (stub.mode === 'slow-body') {
      // The headers at once, the last bytes only after the first-byte limit has passed.
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': '4' });
      res.write('ab');
      setTimeout(() => res.end('cd'), LIMIT_MS * 2);
    }
    // silent: the request is never answered.
  });
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  stub.url = `http://127.0.0.1:${String(address.port)}`;
});

afterAll(async () => {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((resolve) => {
    server?.close(() => {
      resolve();
    });
  });
});

setupGovernanceApp({
  env: () => ({
    S3_ENDPOINT: stub.url,
    S3_FORCE_PATH_STYLE: 'true',
    S3_ACCESS_KEY_ID: 'fake-s3-key-id-storage-faults',
    S3_SECRET_ACCESS_KEY: 'fake-s3-secret-storage-faults',
  }),
  providers: [
    {
      provide: STORAGE_TIME_LIMITS,
      useValue: { putMs: LIMIT_MS, copyMs: LIMIT_MS, getFirstByteMs: LIMIT_MS, deleteMs: LIMIT_MS },
    },
  ],
});

beforeEach(() => {
  stub.requests.length = 0;
});

afterEach(() => {
  // Ends the requests a silent stub left open, so they do not outlive the test.
  for (const socket of sockets) socket.destroy();
});

/** The failure of `call`, and how long it took. */
async function failureOf(call: () => Promise<unknown>): Promise<{ error: unknown; ms: number }> {
  const started = Date.now();
  try {
    await call();
  } catch (error: unknown) {
    return { error, ms: Date.now() - started };
  }
  throw new Error('The call did not fail.');
}

const storage = (): StorageService => appGet(StorageService);
const KEY = `uploads/cards/${uuidv7()}/${uuidv7()}`;
const OPERATIONS: [string, () => Promise<unknown>][] = [
  ['put', () => storage().put(KEY, Buffer.from('abc'), 'text/plain')],
  ['copy', () => storage().copy(KEY, `attachments/cards/${uuidv7()}/${uuidv7()}`)],
  ['get', () => storage().get(KEY)],
  ['get with a range', () => storage().get(KEY, { start: 0, end: 1 })],
  ['delete', () => storage().delete(KEY)],
];

it('the real time limits are 10 s for a put and a copy, 5 s for the first byte of a get and a delete', () => {
  expect(DEFAULT_STORAGE_TIME_LIMITS).toEqual({
    putMs: 10_000,
    copyMs: 10_000,
    getFirstByteMs: 5_000,
    deleteMs: 5_000,
  });
});

describe('the storage adapter', () => {
  it.each(OPERATIONS)(
    '%s: a 500 is StorageUnavailable FAILED, without a retry',
    async (_name, call) => {
      stub.mode = 'fail';
      const { error } = await failureOf(call);
      expect(error).toBeInstanceOf(StorageUnavailable);
      expect(error).toMatchObject({ code: 'STORAGE_UNAVAILABLE', reason: 'FAILED' });
      expect(stub.requests).toHaveLength(1);
    },
  );

  it.each(OPERATIONS)(
    '%s: a provider that never answers is StorageUnavailable TIMEOUT at the time limit',
    async (_name, call) => {
      stub.mode = 'silent';
      const { error, ms } = await failureOf(call);
      expect(error).toBeInstanceOf(StorageUnavailable);
      expect(error).toMatchObject({ reason: 'TIMEOUT' });
      expect(ms).toBeGreaterThanOrEqual(LIMIT_MS - 10);
      expect(ms).toBeLessThan(LIMIT_MS + SLACK_MS);
      expect(stub.requests).toHaveLength(1);
    },
  );

  it('a get is limited until its first byte only: a body slower than the limit is read whole', async () => {
    stub.mode = 'slow-body';
    const object = await storage().get(KEY);
    const chunks: Buffer[] = [];
    for await (const chunk of object.body as AsyncIterable<Buffer>) chunks.push(chunk);
    expect(Buffer.concat(chunks).toString()).toBe('abcd');
    expect(object.contentLength).toBe(4);
  });
});

describe('the upload attempt', () => {
  async function card(): Promise<{ token: string; cardId: string }> {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    const assignee = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
    const reviewer = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
    await fixtureClient().query(
      'UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1',
      [reviewer.workspaceEpisodeId],
    );
    const boardId = await insertBoard(fixtureClient(), {
      workspaceId,
      createdByUserId: owner.userId,
      name: uniqueBoardName(),
    });
    const response = await as(owner.token)
      .post(`/boards/${boardId}/cards`)
      .send({
        operationId: uuidv7(),
        title: recordSecret(`Card ${uuidv7()}`),
        assigneeUserId: assignee.userId,
        reviewerUserId: reviewer.userId,
      });
    expect(response.status).toBe(200);
    return {
      token: assignee.token,
      cardId: (response.body as { data: { cardId: string } }).data.cardId,
    };
  }

  async function attempts(cardId: string): Promise<number> {
    const [row] = await testDb().prisma.$queryRaw<{ count: number }[]>`
      SELECT count(*)::integer AS count FROM upload_attempts WHERE card_id = ${cardId}::uuid`;
    return row?.count ?? -1;
  }

  it.each(['fail', 'silent'] as const)(
    'a provider that %s answers 503 STORAGE_UNAVAILABLE within the time limit and leaves no attempt row',
    async (mode) => {
      const { token, cardId } = await card();
      stub.mode = mode;
      const started = Date.now();
      const response = await as(token)
        .post(`/cards/${cardId}/upload-attempts`)
        .query({ filename: recordSecret(`notes-${uuidv7()}.txt`) })
        .set('Content-Type', 'application/octet-stream')
        .send(Buffer.from(`${recordSecret(`Notes ${uuidv7()}`)}\n`));
      expect(Date.now() - started).toBeLessThan(LIMIT_MS + SLACK_MS);
      expectError(response, 'STORAGE_UNAVAILABLE', 503);
      expect(errorEnvelopeSchema.parse(response.body).errors).toEqual([
        {
          code: 'STORAGE_UNAVAILABLE',
          field: null,
          message: 'File storage is unavailable; try again',
        },
      ]);
      expect(JSON.stringify(response.body)).not.toContain('stub provider message');
      expect(stub.requests).toEqual(['PUT']);
      expect(await attempts(cardId)).toBe(0);
      expect(appGet(UploadAttemptsService).bodiesInFlight).toBe(0);
    },
  );
});
