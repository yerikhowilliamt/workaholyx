// Storage fault injection (System Design §9.2 "storage/provider fault injection", §5.2): the
// application's S3 client is pointed at a local stub server that answers every request with a
// 500, never answers, or sends a body slowly, and the storage adapter and the upload attempt are
// run against it, and the download route through it. Every failure is one StorageUnavailable within the call's time limit; an upload
// whose object could not be written leaves no attempt row, a finalization whose copy or head
// failed registers nothing and stores no receipt, one whose delete after COMMIT failed still
// answers 200 with its file registered, and every failure leaves one
// storage.failed line that names the operation and the provider's status and code, never its
// message. A download whose get fails answers the envelope, one whose body breaks after the first
// byte is aborted and logged, and one whose client leaves closes the storage stream. The time limits are shortened for the run through their provider, each to its own
// value, so a call that used another call's limit ends outside its window; their real values are
// checked on their own.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { finished } from 'node:stream/promises';
import { errorEnvelopeSchema } from '@workaholyx/contracts';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import {
  DEFAULT_STORAGE_TIME_LIMITS,
  OperationsStorage,
  STORAGE_TIME_LIMITS,
  StorageService,
  type StoredObject,
  StorageUnavailable,
} from '../../src/common/storage/storage.service';
import { UploadAttemptsService } from '../../src/modules/discussion/upload-attempts.service';
import {
  cardContextRef,
  insertAttachment,
  insertBoard,
  insertUploadAttempt,
} from '../support/fixtures';
import {
  appGet,
  as,
  expectError,
  fixtureClient,
  linesSince,
  logged,
  logMark,
  ownedWorkspace,
  recordSecret,
  setupGovernanceApp,
  testDb,
  uniqueBoardName,
  WARN,
  workspaceActorIn,
} from '../support/governance-app';

/** Each limit is 600 ms from the next, more than a call may overrun its own (OVERRUN_MS). */
const LIMITS = { putMs: 300, copyMs: 900, getFirstByteMs: 1_500, deleteMs: 2_100 } as const;
const OVERRUN_MS = 500;
/** An upload through the route ends after the put's limit, and well before this. */
const ROUTE_SLACK_MS = 2_000;

/**
 * fail: 500 with an S3 error document; odd-code: the same with a code that is no identifier;
 * silent: never answers; slow-body: the last bytes after the first-byte limit; no-length: a 200
 * without Content-Length; open-no-length: the same, its body never ending; broken-body: two of
 * four bytes, then the connection closed; open-body: two bytes of a long body that never ends;
 * copy-only: a copy succeeds and every other request fails as `fail`; delete-fails: a copy and a
 * head succeed and a delete fails as `fail`; truncated: a list answers one entry and says there are
 * more, with no token to ask for them; page-two-fails: a list answers one entry and a token, and
 * every request that carries the token fails as `fail`; forbidden: 403 with an S3 error document,
 * as S3 answers a head of a missing key to a caller without list permission.
 */
type Mode =
  | 'fail'
  | 'odd-code'
  | 'silent'
  | 'slow-body'
  | 'no-length'
  | 'open-no-length'
  | 'broken-body'
  | 'open-body'
  | 'copy-only'
  | 'delete-fails'
  | 'truncated'
  | 'page-two-fails'
  | 'forbidden';

interface Stub {
  mode: Mode;
  readonly requests: string[];
  url: string;
  /** Settles when the connection of the last request closes. */
  closed: Promise<void>;
}

const stub: Stub = { mode: 'fail', requests: [], url: '', closed: Promise.resolve() };
let server: Server | undefined;
const sockets = new Set<Socket>();

// Started before the application, which reads the stub's address when it starts.
beforeAll(async () => {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    stub.requests.push(req.method ?? '');
    stub.closed = new Promise((resolve) => {
      req.socket.once('close', () => {
        resolve();
      });
    });
    req.resume();
    const copying = req.headers['x-amz-copy-source'] !== undefined;
    const query = new URL(req.url ?? '/', 'http://stub').searchParams;
    const versions = query.has('versions');
    const nextPage = query.has('continuation-token') || query.has('key-marker');
    const listPage = (more: boolean): string =>
      '<?xml version="1.0" encoding="UTF-8"?>' +
      (versions
        ? '<ListVersionsResult><Name>stub</Name><IsTruncated>true</IsTruncated>' +
          '<Version><Key>stub-key</Key><VersionId>stub-version</VersionId><IsLatest>true</IsLatest></Version>' +
          (more
            ? '<NextKeyMarker>stub-key</NextKeyMarker><NextVersionIdMarker>stub-version</NextVersionIdMarker>'
            : '') +
          '</ListVersionsResult>'
        : '<ListBucketResult><Name>stub</Name><KeyCount>1</KeyCount><IsTruncated>true</IsTruncated>' +
          '<Contents><Key>stub-key</Key></Contents>' +
          (more ? '<NextContinuationToken>stub-token</NextContinuationToken>' : '') +
          '</ListBucketResult>');
    if (stub.mode === 'truncated' || (stub.mode === 'page-two-fails' && !nextPage)) {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(listPage(stub.mode === 'page-two-fails'));
    } else if (stub.mode === 'forbidden') {
      res.writeHead(403, { 'Content-Type': 'application/xml' });
      res.end(
        '<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code>' +
          '<Message>stub provider message</Message></Error>',
      );
    } else if (stub.mode === 'delete-fails' && req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': '4' });
      res.end();
    } else if ((stub.mode === 'copy-only' || stub.mode === 'delete-fails') && copying) {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(
        '<?xml version="1.0" encoding="UTF-8"?><CopyObjectResult><ETag>"stub"</ETag>' +
          '<LastModified>2026-12-06T00:00:00.000Z</LastModified></CopyObjectResult>',
      );
    } else if (
      stub.mode === 'fail' ||
      stub.mode === 'copy-only' ||
      stub.mode === 'delete-fails' ||
      stub.mode === 'page-two-fails'
    ) {
      res.writeHead(500, { 'Content-Type': 'application/xml' });
      res.end(
        '<?xml version="1.0" encoding="UTF-8"?><Error><Code>InternalError</Code>' +
          '<Message>stub provider message</Message></Error>',
      );
    } else if (stub.mode === 'odd-code') {
      res.writeHead(500, { 'Content-Type': 'application/xml' });
      res.end(
        '<?xml version="1.0" encoding="UTF-8"?><Error><Code>stub provider message code</Code>' +
          '<Message>stub provider message</Message></Error>',
      );
    } else if (stub.mode === 'no-length') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Transfer-Encoding': 'chunked' });
      res.end('abcd');
    } else if (stub.mode === 'open-no-length') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Transfer-Encoding': 'chunked' });
      res.write('ab');
    } else if (stub.mode === 'broken-body') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': '4' });
      res.write('ab', () => res.socket?.destroy());
    } else if (stub.mode === 'open-body') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': '1000000' });
      res.write('ab');
    } else if (stub.mode === 'slow-body') {
      // The headers at once, the last bytes only after the first-byte limit has passed.
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': '4' });
      res.write('ab');
      setTimeout(() => res.end('cd'), LIMITS.getFirstByteMs + 300);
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

const ACCESS_KEY_ID = 'fake-s3-key-id-storage-faults';
const SECRET_ACCESS_KEY = 'fake-s3-secret-storage-faults';

setupGovernanceApp({
  env: () => ({
    S3_ENDPOINT: stub.url,
    S3_FORCE_PATH_STYLE: 'true',
    S3_ACCESS_KEY_ID: ACCESS_KEY_ID,
    S3_SECRET_ACCESS_KEY: SECRET_ACCESS_KEY,
  }),
  providers: [{ provide: STORAGE_TIME_LIMITS, useValue: LIMITS }],
});

beforeEach(() => {
  stub.requests.length = 0;
});

afterEach(() => {
  jest.restoreAllMocks();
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
/** The operation as its log line names it, its own limit, and the call. */
const OPERATIONS: [string, string, number, () => Promise<unknown>][] = [
  ['put', 'put', LIMITS.putMs, () => storage().put(KEY, Buffer.from('abc'), 'text/plain')],
  [
    'copy',
    'copy',
    LIMITS.copyMs,
    () => storage().copy(KEY, `attachments/cards/${uuidv7()}/${uuidv7()}`),
  ],
  ['get', 'get', LIMITS.getFirstByteMs, () => storage().get(KEY)],
  [
    'get with a range',
    'get',
    LIMITS.getFirstByteMs,
    () => storage().get(KEY, { start: 0, end: 1 }),
  ],
  ['head', 'head', LIMITS.getFirstByteMs, () => storage().head(KEY)],
  ['exists', 'head', LIMITS.getFirstByteMs, () => storage().exists(KEY)],
  ['delete', 'delete', LIMITS.deleteMs, () => storage().delete(KEY)],
  ['list', 'list', LIMITS.getFirstByteMs, () => storage().list('attachments/cards/')],
  [
    'listVersions',
    'list',
    LIMITS.getFirstByteMs,
    () => storage().listVersions('attachments/cards/'),
  ],
];

/**
 * The storage.failed lines since `mark`, after checking that no line holds the key, the provider's
 * text or a credential.
 */
function failureLines(mark: number): Record<string, unknown>[] {
  for (const line of linesSince(mark)) {
    for (const value of ['stub provider message', KEY, ACCESS_KEY_ID, SECRET_ACCESS_KEY]) {
      expect(line).not.toContain(value);
    }
  }
  return logged('storage.failed', mark);
}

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
    '%s: a 500 is StorageUnavailable FAILED, without a retry, logged with the provider status and code',
    async (_name, operation, _limit, call) => {
      stub.mode = 'fail';
      const mark = logMark();
      const { error } = await failureOf(call);
      expect(error).toBeInstanceOf(StorageUnavailable);
      expect(error).toMatchObject({ code: 'STORAGE_UNAVAILABLE', reason: 'FAILED' });
      expect(stub.requests).toHaveLength(1);
      // A HEAD response carries no error document, so the client names no provider code.
      const providerCode = operation === 'head' ? 'Unknown' : 'InternalError';
      expect(failureLines(mark)).toMatchObject([
        { operation, reason: 'FAILED', providerStatus: 500, providerCode },
      ]);
    },
  );

  it.each(OPERATIONS)(
    '%s: a provider that never answers is StorageUnavailable TIMEOUT at its own time limit',
    async (_name, operation, limit, call) => {
      stub.mode = 'silent';
      const mark = logMark();
      const { error, ms } = await failureOf(call);
      expect(error).toBeInstanceOf(StorageUnavailable);
      expect(error).toMatchObject({ reason: 'TIMEOUT' });
      expect(ms).toBeGreaterThanOrEqual(limit - 10);
      expect(ms).toBeLessThan(limit + OVERRUN_MS);
      expect(stub.requests).toHaveLength(1);
      const [line, ...more] = failureLines(mark);
      expect(more).toEqual([]);
      expect(line).toMatchObject({ operation, reason: 'TIMEOUT', providerStatus: null });
      expect(line?.durationMs).toBeGreaterThanOrEqual(limit - 10);
    },
    10_000,
  );

  it('exists: in the operations bucket a 403 is false, not a failure, and is not logged; a head still fails on it', async () => {
    stub.mode = 'forbidden';
    const mark = logMark();
    await expect(appGet(OperationsStorage).exists(KEY)).resolves.toBe(false);
    expect(stub.requests).toEqual(['HEAD']);
    expect(failureLines(mark)).toEqual([]);
    await expect(appGet(OperationsStorage).head(KEY)).rejects.toBeInstanceOf(StorageUnavailable);
  });

  it('exists: in the attachments bucket a 403 is a logged StorageUnavailable, never a missing object', async () => {
    stub.mode = 'forbidden';
    const mark = logMark();
    await expect(storage().exists(KEY)).rejects.toBeInstanceOf(StorageUnavailable);
    expect(failureLines(mark)).toMatchObject([{ operation: 'head', providerStatus: 403 }]);
  });

  // A listing that a caller reads as "the prefix is empty" must never be a part of the truth.
  it.each([
    ['list', () => storage().list('attachments/cards/')],
    ['listVersions', () => storage().listVersions('attachments/cards/')],
  ] as const)(
    '%s: a page that says there is more but names no way to ask for it is StorageUnavailable FAILED, not a partial listing',
    async (_name, call) => {
      stub.mode = 'truncated';
      const mark = logMark();
      const { error } = await failureOf(call);
      expect(error).toBeInstanceOf(StorageUnavailable);
      expect(error).toMatchObject({ reason: 'FAILED' });
      expect(failureLines(mark)).toMatchObject([
        {
          operation: 'list',
          reason: 'FAILED',
          providerStatus: 200,
          providerCode: 'IncompleteResponse',
        },
      ]);
    },
  );

  it.each([
    ['list', () => storage().list('attachments/cards/')],
    ['listVersions', () => storage().listVersions('attachments/cards/')],
  ] as const)(
    '%s: a failure on the second page is StorageUnavailable FAILED, and the first page is not returned',
    async (_name, call) => {
      stub.mode = 'page-two-fails';
      const mark = logMark();
      const { error } = await failureOf(call);
      expect(error).toBeInstanceOf(StorageUnavailable);
      expect(stub.requests).toHaveLength(2);
      expect(failureLines(mark)).toMatchObject([
        { operation: 'list', reason: 'FAILED', providerStatus: 500, providerCode: 'InternalError' },
      ]);
    },
  );

  it('a provider code that is no short identifier is logged as null', async () => {
    stub.mode = 'odd-code';
    const mark = logMark();
    const { error } = await failureOf(() => storage().delete(KEY));
    expect(error).toMatchObject({ reason: 'FAILED' });
    expect(failureLines(mark)).toMatchObject([
      { operation: 'delete', reason: 'FAILED', providerStatus: 500, providerCode: null },
    ]);
  });

  it.each([
    ['get', () => storage().get(KEY)],
    ['head', () => storage().head(KEY)],
  ] as const)(
    'a %s answered without a length is StorageUnavailable FAILED and logged',
    async (operation, call) => {
      stub.mode = 'no-length';
      const mark = logMark();
      const { error } = await failureOf(call);
      expect(error).toMatchObject({ reason: 'FAILED' });
      // The provider answered, so its status is known.
      expect(failureLines(mark)).toMatchObject([
        {
          operation,
          reason: 'FAILED',
          providerStatus: 200,
          providerCode: 'IncompleteResponse',
        },
      ]);
    },
  );

  it('a get answered without a length closes the stream of its body', async () => {
    stub.mode = 'open-no-length';
    const { error } = await failureOf(() => storage().get(KEY));
    expect(error).toMatchObject({ reason: 'FAILED' });
    // Settles only when the adapter closed the connection; the body would otherwise stay open.
    await stub.closed;
  });

  it('a get is limited until its first byte only: a body slower than the limit is read whole', async () => {
    stub.mode = 'slow-body';
    const object = await storage().get(KEY);
    const chunks: Buffer[] = [];
    for await (const chunk of object.body as AsyncIterable<Buffer>) chunks.push(chunk);
    expect(Buffer.concat(chunks).toString()).toBe('abcd');
    expect(object.contentLength).toBe(4);
  });
});

/** A card of a new workspace, with its assignee's token and ID. */
async function card(): Promise<{ token: string; userId: string; cardId: string }> {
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
    userId: assignee.userId,
    cardId: (response.body as { data: { cardId: string } }).data.cardId,
  };
}

describe('the upload attempt', () => {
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
      const name = recordSecret(`notes-${uuidv7()}.txt`);
      const content = recordSecret(`Notes ${uuidv7()}`);
      const mark = logMark();
      const started = Date.now();
      const response = await as(token)
        .post(`/cards/${cardId}/upload-attempts`)
        .query({ filename: name })
        .set('Content-Type', 'application/octet-stream')
        .send(Buffer.from(`${content}\n`));
      expect(Date.now() - started).toBeLessThan(LIMITS.putMs + ROUTE_SLACK_MS);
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
      expect(failureLines(mark)).toMatchObject([
        { operation: 'put', reason: mode === 'fail' ? 'FAILED' : 'TIMEOUT' },
      ]);
      expect(logged('http.exception', mark)).toMatchObject([
        { level: WARN, code: 'STORAGE_UNAVAILABLE', status: 503 },
      ]);
      for (const line of linesSince(mark)) {
        expect(line).not.toContain(name);
        expect(line).not.toContain(content);
      }
    },
  );
});

describe('the finalization', () => {
  async function stateOf(cardId: string, attemptId: string): Promise<Record<string, unknown>> {
    const [row] = await testDb().prisma.$queryRaw<Record<string, unknown>[]>`
      SELECT c.version::integer AS version,
             (SELECT count(*)::integer FROM attachments WHERE card_id = c.id) AS files,
             (SELECT count(*)::integer FROM card_changes
               WHERE card_id = c.id AND change_type = 'ATTACHMENT_ADDED') AS changes,
             (SELECT status::text FROM upload_attempts WHERE id = ${attemptId}::uuid) AS attempt
        FROM cards c WHERE c.id = ${cardId}::uuid`;
    return row ?? {};
  }

  it.each([
    ['a copy that fails', 'fail', 'copy', 'FAILED', ['PUT'], LIMITS.copyMs],
    ['a copy that never answers', 'silent', 'copy', 'TIMEOUT', ['PUT'], LIMITS.copyMs],
    ['a head that fails after the copy', 'copy-only', 'head', 'FAILED', ['PUT', 'HEAD'], 0],
  ] as const)(
    '%s answers 503 STORAGE_UNAVAILABLE within the time limit: no receipt, no file, the attempt still STORED',
    async (_name, mode, operation, reason, requests, limit) => {
      const { token, userId, cardId } = await card();
      const name = recordSecret(`notes-${uuidv7()}.txt`);
      const { uploadAttemptId } = await insertUploadAttempt(fixtureClient(), {
        cardId,
        actorUserId: userId,
        declaredFilename: name,
        status: 'STORED',
      });
      stub.mode = mode;
      const operationId = uuidv7();
      // Made before the clock starts: the time limit under test covers the route only.
      const contextRef = await cardContextRef(fixtureClient(), userId, cardId, { version: 0 });
      const mark = logMark();
      const started = Date.now();
      const response = await as(token)
        .post(`/cards/${cardId}/attachments`)
        .send({ operationId, expectedVersion: 0, contextRef, uploadAttemptId });
      expect(Date.now() - started).toBeLessThan(limit + ROUTE_SLACK_MS);
      expectError(response, 'STORAGE_UNAVAILABLE', 503);
      expect(JSON.stringify(response.body)).not.toContain('stub provider message');
      expect(stub.requests).toEqual(requests);
      const [receipt] = await testDb().prisma.$queryRaw<unknown[]>`
        SELECT id FROM operation_receipts WHERE id = ${operationId}::uuid`;
      expect(receipt).toBeUndefined();
      expect(await stateOf(cardId, uploadAttemptId)).toEqual({
        version: 0,
        files: 0,
        changes: 0,
        attempt: 'STORED',
      });
      expect(failureLines(mark)).toMatchObject([{ operation, reason }]);
      for (const line of linesSince(mark)) expect(line).not.toContain(name);
      // A refusal before the transaction is logged as one in it is.
      expect(logged('card.command', mark)).toMatchObject([
        { command: 'attachment.finalize', status: null, code: 'STORAGE_UNAVAILABLE', cardId },
      ]);
    },
  );

  it('a delete of the temporary object that fails after COMMIT changes nothing: the file is registered and the answer is 200', async () => {
    const { token, userId, cardId } = await card();
    const { uploadAttemptId } = await insertUploadAttempt(fixtureClient(), {
      cardId,
      actorUserId: userId,
      declaredFilename: recordSecret(`notes-${uuidv7()}.txt`),
      status: 'STORED',
    });
    stub.mode = 'delete-fails';
    const mark = logMark();
    const response = await as(token)
      .post(`/cards/${cardId}/attachments`)
      .send({
        operationId: uuidv7(),
        expectedVersion: 0,
        contextRef: await cardContextRef(fixtureClient(), userId, cardId, { version: 0 }),
        uploadAttemptId,
      });
    expect(response.status).toBe(200);
    expect(stub.requests).toEqual(['PUT', 'HEAD', 'DELETE']);
    expect(await stateOf(cardId, uploadAttemptId)).toEqual({
      version: 1,
      files: 1,
      changes: 1,
      attempt: 'FINALIZED',
    });
    expect(failureLines(mark)).toMatchObject([{ operation: 'delete', reason: 'FAILED' }]);
    expect(logged('card.command', mark)).toMatchObject([
      {
        command: 'attachment.finalize',
        status: 'APPLIED',
        code: 'OK',
        attachmentId: uploadAttemptId,
      },
    ]);
  });
});

describe('the download', () => {
  /** A file of the card whose object the stub serves; its name is a recorded secret. */
  async function file(): Promise<{ token: string; path: string; name: string }> {
    const { token, cardId } = await card();
    const name = recordSecret(`notes-${uuidv7()}.txt`);
    const { attachmentId } = await insertAttachment(fixtureClient(), {
      cardId,
      originalFilename: name,
      sizeBytes: 4,
    });
    return { token, path: `/attachments/${attachmentId}/content`, name };
  }

  function expectNoNameLogged(mark: number, name: string): void {
    for (const line of linesSince(mark)) expect(line).not.toContain(name);
  }

  it.each([
    ['fails', 'fail'],
    ['never answers', 'silent'],
  ] as const)(
    'a get that %s before the first byte answers 503 STORAGE_UNAVAILABLE in the envelope',
    async (_name, mode) => {
      const { token, path, name } = await file();
      stub.mode = mode;
      const mark = logMark();
      const response = await as(token).get(path);
      expectError(response, 'STORAGE_UNAVAILABLE', 503);
      expect(response.headers['content-disposition']).toBeUndefined();
      expect(JSON.stringify(response.body)).not.toContain('stub provider message');
      expect(stub.requests).toEqual(['GET']);
      expect(failureLines(mark)).toMatchObject([
        { operation: 'get', reason: mode === 'fail' ? 'FAILED' : 'TIMEOUT' },
      ]);
      expectNoNameLogged(mark, name);
    },
    10_000,
  );

  it('a body that breaks after the first byte aborts the response and is logged', async () => {
    const { token, path, name } = await file();
    stub.mode = 'broken-body';
    const service = storage();
    const original = service.bodyFailed.bind(service);
    const reported = new Promise<void>((resolve) => {
      jest.spyOn(service, 'bodyFailed').mockImplementationOnce((startedAt) => {
        original(startedAt);
        resolve();
      });
    });
    const mark = logMark();
    const outcome = await as(token)
      .get(path)
      .then(
        () => 'complete',
        () => 'aborted',
      );
    await reported;
    expect(outcome).toBe('aborted');
    expect(failureLines(mark)).toMatchObject([
      { operation: 'get', reason: 'BODY_FAILED', providerStatus: null, providerCode: null },
    ]);
    expectNoNameLogged(mark, name);
  });

  it('a client that leaves during the body closes the storage stream, and logs no failure', async () => {
    const { token, path } = await file();
    stub.mode = 'open-body';
    const bodyFailed = jest.spyOn(storage(), 'bodyFailed');
    const get = jest.spyOn(storage(), 'get');
    const mark = logMark();
    await as(token)
      .get(path)
      .buffer(true)
      .parse((res, done) => {
        res.once('data', () => {
          (res as unknown as IncomingMessage).destroy();
          done(null, null);
        });
      })
      .catch(() => undefined);
    // Settles only when the API closed its storage connection after the client left.
    await stub.closed;
    // The API's end of that stream closed too, so the pipeline's callback has been scheduled; it
    // runs before the next turn of the event loop.
    const served = (await get.mock.results[0]?.value) as StoredObject;
    await finished(served.body).catch(() => undefined);
    await new Promise(setImmediate);
    expect(bodyFailed).not.toHaveBeenCalled();
    expect(logged('storage.failed', mark)).toEqual([]);
  });
});
