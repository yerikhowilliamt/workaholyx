// File download through HTTP on real PostgreSQL and the Compose MinIO (FR-10, FR-22, AC-45,
// System Design §5.2, §8.2, D-13): every reader of the card's workspace downloads an active file
// and a removed one kept for retention, the bytes streamed from the private object with the
// headers that keep a file from running as a page; a purged file and every caller who cannot read
// the card are refused, on every request, a range request included. One byte range is served
// with 206; several ranges or an unsatisfiable one answer 416 without a storage call. A process
// streams at most 16 downloads at once (the storage bodies are held open by a seam on the
// storage read), and a response idle for the limit is ended. Files are
// made through the upload and finalization routes. Filenames and file contents are recorded
// secrets: none may reach a log line.
import {
  cardHistoryItemSchema,
  errorEnvelopeSchema,
  type ErrorCode,
  paginatedEnvelopeSchema,
  successEnvelopeSchema,
  uploadAttemptResultSchema,
} from '@workaholyx/contracts';
import { type ClientRequest, get as httpGet } from 'node:http';
import { PassThrough } from 'node:stream';
import type { Response } from 'supertest';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import {
  type StoredObject,
  StorageService,
  StorageUnavailable,
} from '../../src/common/storage/storage.service';
import {
  AttachmentDownloadService,
  DEFAULT_DOWNLOAD_LIMITS,
  DOWNLOAD_LIMITS,
} from '../../src/modules/discussion/attachment-download.service';
import { DiscussionModule } from '../../src/modules/discussion/discussion.module';
import { cardContextRef, insertBoard } from '../support/fixtures';
import {
  account,
  api,
  appGet,
  appPort,
  as,
  cookie,
  expectError,
  expectFields,
  expectNoSecretLogged,
  fixtureClient,
  logged,
  logMark,
  ownedWorkspace,
  rateLimiter,
  recordSecret,
  setupGovernanceApp,
  testDb,
  uniqueBoardName,
  WORKSPACE_ACTOR_STATES,
  type WorkspaceActor,
  type WorkspaceActorState,
  workspaceActorIn,
} from '../support/governance-app';

jest.setTimeout(30_000);

// The slots are the real ones; the idle timeout is an object the download-limit tests change, so a
// held body outlives the test's own steps and the idle tests do not wait 30 s.
const downloadLimits = { ...DEFAULT_DOWNLOAD_LIMITS };
setupGovernanceApp({ providers: [{ provide: DOWNLOAD_LIMITS, useValue: downloadLimits }] });

afterEach(() => {
  jest.restoreAllMocks();
});

const uploadEnvelope = successEnvelopeSchema(uploadAttemptResultSchema);

interface Setup {
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly boardId: string;
  readonly owner: WorkspaceActor;
  readonly assignee: WorkspaceActor;
  readonly reviewer: WorkspaceActor;
}

async function setup(): Promise<Setup> {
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
  return { organizationId, workspaceId, boardId, owner, assignee, reviewer };
}

async function newCard(s: Setup): Promise<string> {
  const response = await as(s.owner.token)
    .post(`/boards/${s.boardId}/cards`)
    .send({
      operationId: uuidv7(),
      title: recordSecret(`Card ${uuidv7()}`),
      assigneeUserId: s.assignee.userId,
      reviewerUserId: s.reviewer.userId,
    });
  expect(response.status).toBe(200);
  return (response.body as { data: { cardId: string } }).data.cardId;
}

async function cardVersion(cardId: string): Promise<number> {
  const [row] = await testDb().prisma.$queryRaw<{ version: number }[]>`
    SELECT version::integer AS version FROM cards WHERE id = ${cardId}::uuid`;
  if (row === undefined) throw new Error('No such card.');
  return row.version;
}

interface File {
  readonly attachmentId: string;
  readonly cardId: string;
  readonly bytes: Buffer;
  readonly name: string;
}

/** Uploads and finalizes a text file of the assignee; `name` defaults to a fresh one. */
async function addFile(s: Setup, name = `file-${uuidv7()}.txt`): Promise<File> {
  const cardId = await newCard(s);
  recordSecret(name);
  const bytes = Buffer.from(
    `${recordSecret(`Notes ${uuidv7()}`)}\nline two of the file\nline three\n`,
    'utf8',
  );
  const uploaded = await as(s.assignee.token)
    .post(`/cards/${cardId}/upload-attempts`)
    .query({ filename: name })
    .set('Content-Type', 'application/octet-stream')
    .send(bytes);
  expect(uploaded.status).toBe(200);
  const attachmentId = uploadEnvelope.parse(uploaded.body).data.uploadAttemptId;
  const version = await cardVersion(cardId);
  const finalized = await as(s.assignee.token)
    .post(`/cards/${cardId}/attachments`)
    .send({
      operationId: uuidv7(),
      expectedVersion: version,
      // The server refuses a token issued to another user than the sender.
      contextRef: await cardContextRef(fixtureClient(), s.assignee.userId, cardId, { version }),
      uploadAttemptId: attachmentId,
    });
  expect(finalized.status).toBe(200);
  return { attachmentId, cardId, bytes, name };
}

async function removeFile(s: Setup, file: File): Promise<void> {
  const version = await cardVersion(file.cardId);
  const removed = await as(s.owner.token)
    .post(`/attachments/${file.attachmentId}/remove`)
    .send({
      operationId: uuidv7(),
      expectedVersion: version,
      contextRef: await cardContextRef(fixtureClient(), s.owner.userId, file.cardId, { version }),
    });
  expect(removed.status).toBe(200);
}

/** A download as raw bytes, whatever the content type. */
const download = (token: string, attachmentId: string, range?: string) => {
  const request = as(token)
    .get(`/attachments/${attachmentId}/content`)
    .buffer(true)
    .parse((res, done) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        done(null, Buffer.concat(chunks));
      });
    });
  return range === undefined ? request : request.set('Range', range);
};

/** The headers of System Design §8.2 and the bytes, for a whole file or one range. */
function expectServed(
  response: Response,
  file: File,
  range?: { start: number; end: number },
): void {
  const expected =
    range === undefined ? file.bytes : file.bytes.subarray(range.start, range.end + 1);
  expect(response.status).toBe(range === undefined ? 200 : 206);
  expect(Buffer.compare(response.body as Buffer, expected)).toBe(0);
  expect(response.headers).toMatchObject({
    'content-type': 'text/plain',
    'content-length': String(expected.length),
    'content-disposition': `attachment; filename="${file.name}"; filename*=UTF-8''${file.name}`,
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'cache-control': 'private, no-store',
  });
  if (range === undefined) expect(response.headers['content-range']).toBeUndefined();
  else {
    expect(response.headers['content-range']).toBe(
      `bytes ${String(range.start)}-${String(range.end)}/${String(file.bytes.length)}`,
    );
  }
  expect(response.get('Set-Cookie')).toBeUndefined();
}

/** The error answer of a download, its body read as the envelope it is. */
function expectRefused(response: Response, code: ErrorCode, status: number): void {
  expect(response.status).toBe(status);
  const body = errorEnvelopeSchema.parse(
    JSON.parse((response.body as Buffer).toString('utf8')) as unknown,
  );
  expect(body).toMatchObject({ data: null, code, status });
  expect(response.headers['content-type']).toMatch(/^application\/json/);
}

describe('a reader downloads a file (FR-10)', () => {
  it.each(['workspace member', 'workspace owner', 'organization owner'] as const)(
    'a %s gets the exact bytes with the headers',
    async (state) => {
      const s = await setup();
      const file = await addFile(s);
      const reader = await workspaceActorIn(s.workspaceId, s.organizationId, state);
      expectServed(await download(reader.token, file.attachmentId), file);
    },
  );

  it('a removed file kept for retention downloads through the ID its history item names (AC-45)', async () => {
    const s = await setup();
    const file = await addFile(s);
    await removeFile(s, file);
    const history = await as(s.reviewer.token).get(`/cards/${file.cardId}/changes`);
    const page = paginatedEnvelopeSchema(cardHistoryItemSchema).parse(history.body);
    const removal = page.data.find((item) => item.changeType === 'ATTACHMENT_REMOVED');
    expect(removal?.attachment).toMatchObject({ id: file.attachmentId, state: 'REMOVED' });
    expectServed(await download(s.reviewer.token, removal?.attachment?.id ?? ''), file);
  });

  it('a purged file answers 404 although its object is still stored', async () => {
    const s = await setup();
    const file = await addFile(s);
    await removeFile(s, file);
    await fixtureClient().query(
      "UPDATE attachments SET state = 'PURGED', purged_at = now() WHERE id = $1",
      [file.attachmentId],
    );
    expectRefused(await download(s.owner.token, file.attachmentId), 'NOT_FOUND', 404);
  });

  it('the filename is sent as RFC 6266 filename* and as a plain ASCII fallback', async () => {
    const s = await setup();
    const id = uuidv7();
    const file = await addFile(s, `résumé "final" 100% ${id}.txt`);
    const response = await download(s.owner.token, file.attachmentId);
    expect(response.status).toBe(200);
    expect(response.headers['content-disposition']).toBe(
      `attachment; filename="r_sum_ _final_ 100_ ${id}.txt"; ` +
        `filename*=UTF-8''r%C3%A9sum%C3%A9%20%22final%22%20100%25%20${id}.txt`,
    );
  });

  it("filename* percent-encodes ' ( ) and *, which RFC 8187 does not allow unencoded", async () => {
    const s = await setup();
    const id = uuidv7();
    const file = await addFile(s, `John's (draft)* ${id}.txt`);
    const response = await download(s.owner.token, file.attachmentId);
    expect(response.status).toBe(200);
    expect(response.headers['content-disposition']).toBe(
      `attachment; filename="John's (draft)* ${id}.txt"; ` +
        `filename*=UTF-8''John%27s%20%28draft%29%2A%20${id}.txt`,
    );
  });

  it('an archived board still serves its active and removed files to its readers (reads stay allowed)', async () => {
    const s = await setup();
    const active = await addFile(s);
    const removed = await addFile(s);
    await removeFile(s, removed);
    await fixtureClient().query(
      `UPDATE boards SET status = 'ARCHIVED', archived_at = now(), archived_by_user_id = $2
        WHERE id = $1`,
      [s.boardId, s.owner.userId],
    );
    for (const reader of [s.reviewer, s.owner]) {
      expectServed(await download(reader.token, active.attachmentId), active);
      expectServed(await download(reader.token, removed.attachmentId), removed);
    }
  });
});

describe('every request checks read access now (D-13, AC-45)', () => {
  it.each([undefined, 'bytes=0-9'])(
    'a member whose workspace episode was deactivated is refused (Range: %s)',
    async (range) => {
      const s = await setup();
      const file = await addFile(s);
      const reader = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
      expect((await download(reader.token, file.attachmentId, range)).status).toBe(
        range === undefined ? 200 : 206,
      );
      await fixtureClient().query(
        "UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now() WHERE id = $1",
        [reader.workspaceEpisodeId],
      );
      expectRefused(await download(reader.token, file.attachmentId, range), 'FORBIDDEN', 403);
    },
  );

  it.each([undefined, 'bytes=0-9'])(
    'a member whose workspace episode ended is refused with 404 (Range: %s)',
    async (range) => {
      const s = await setup();
      const file = await addFile(s);
      expect((await download(s.reviewer.token, file.attachmentId, range)).status).toBe(
        range === undefined ? 200 : 206,
      );
      await fixtureClient().query(
        `UPDATE workspace_memberships SET status = 'ENDED', end_reason = 'REMOVED', ended_at = now()
          WHERE id = $1`,
        [s.reviewer.workspaceEpisodeId],
      );
      expectRefused(await download(s.reviewer.token, file.attachmentId, range), 'NOT_FOUND', 404);
    },
  );
});

describe('every caller of the authorization matrix (FR-10)', () => {
  const READ: Record<WorkspaceActorState, [number, ErrorCode | 'OK']> = {
    none: [404, 'NOT_FOUND'],
    'organization member': [404, 'NOT_FOUND'],
    'deactivated organization member': [404, 'NOT_FOUND'],
    'ended in workspace': [404, 'NOT_FOUND'],
    'deactivated in workspace': [403, 'FORBIDDEN'],
    'deactivated in organization': [403, 'FORBIDDEN'],
    'workspace member': [200, 'OK'],
    'workspace owner': [200, 'OK'],
    'organization owner': [200, 'OK'],
    'other workspace owner': [404, 'NOT_FOUND'],
  };

  it.each(WORKSPACE_ACTOR_STATES)(
    'downloading: a caller who is %s gets the cell',
    async (state) => {
      const s = await setup();
      const file = await addFile(s);
      const caller = await workspaceActorIn(s.workspaceId, s.organizationId, state);
      const [status, code] = READ[state];
      for (const range of [undefined, 'bytes=0-9']) {
        const response = await download(caller.token, file.attachmentId, range);
        if (code === 'OK') expect(response.status).toBe(range === undefined ? 200 : 206);
        else expectRefused(response, code, status);
      }
    },
  );
});

describe('one byte range (RFC 9110 §14)', () => {
  it('bytes=0-9 answers 206 with the first ten bytes and Content-Range', async () => {
    const s = await setup();
    const file = await addFile(s);
    expectServed(await download(s.owner.token, file.attachmentId, 'bytes=0-9'), file, {
      start: 0,
      end: 9,
    });
  });

  it('an open range, a suffix range and an end past the file are served to the last byte', async () => {
    const s = await setup();
    const file = await addFile(s);
    const last = file.bytes.length - 1;
    for (const [range, start] of [
      ['bytes=5-', 5],
      ['bytes=-5', last - 4],
      [`bytes=3-${String(last + 1000)}`, 3],
      ['bytes=-100000', 0],
    ] as const) {
      expectServed(await download(s.owner.token, file.attachmentId, range), file, {
        start,
        end: last,
      });
    }
  });

  it('a Range of another unit is ignored: the whole file with 200', async () => {
    const s = await setup();
    const file = await addFile(s);
    expectServed(await download(s.owner.token, file.attachmentId, 'items=0-9'), file);
  });

  it('several ranges, a malformed range or one past the end answer 416 without a storage call', async () => {
    const s = await setup();
    const file = await addFile(s);
    const get = jest.spyOn(appGet(StorageService), 'get');
    for (const range of [
      'bytes=0-1,4-5',
      'bytes=0-1, 4-5',
      `bytes=${String(file.bytes.length)}-`,
      `bytes=${String(file.bytes.length + 5)}-${String(file.bytes.length + 9)}`,
      'bytes=9-2',
      'bytes=-0',
      'bytes=-',
      'bytes=abc',
      'bytes=',
    ]) {
      const response = await download(s.owner.token, file.attachmentId, range);
      expectRefused(response, 'RANGE_NOT_SATISFIABLE', 416);
      expect(response.headers['content-range']).toBe(`bytes */${String(file.bytes.length)}`);
      expect(response.headers['content-disposition']).toBeUndefined();
    }
    expect(get).not.toHaveBeenCalled();
  });

  it('a caller who cannot read the card gets the read answer before any range answer', async () => {
    const s = await setup();
    const file = await addFile(s);
    const outsider = await workspaceActorIn(s.workspaceId, s.organizationId, 'organization member');
    expectRefused(
      await download(outsider.token, file.attachmentId, 'bytes=0-1,4-5'),
      'NOT_FOUND',
      404,
    );
  });
});

describe('refusals before the file is read', () => {
  it('an unknown file answers 404 and a malformed ID 400 on its path parameter', async () => {
    const s = await setup();
    expectRefused(await download(s.owner.token, uuidv7()), 'NOT_FOUND', 404);
    const malformed = await as(s.owner.token).get('/attachments/x/content');
    expectFields(malformed, ['params.attachmentId']);
  });

  it('no session answers 401 and an unverified account 403 EMAIL_NOT_VERIFIED', async () => {
    const s = await setup();
    const file = await addFile(s);
    expectError(
      await api().get(`/attachments/${file.attachmentId}/content`),
      'UNAUTHENTICATED',
      401,
    );
    expectError(
      await as((await account()).token).get(`/attachments/${file.attachmentId}/content`),
      'EMAIL_NOT_VERIFIED',
      403,
    );
  });

  it('the 601st download of an hour answers 429 RATE_LIMITED, counted per account', async () => {
    const s = await setup();
    const file = await addFile(s);
    for (let count = 0; count < 599; count += 1) {
      rateLimiter().consume('attachment.download', s.reviewer.userId, 600, 3600);
    }
    expect((await download(s.reviewer.token, file.attachmentId)).status).toBe(200);
    expectRefused(await download(s.reviewer.token, file.attachmentId), 'RATE_LIMITED', 429);
    expect((await download(s.owner.token, file.attachmentId)).status).toBe(200);
  });
});

/** Polls an in-process condition (never a fixed sleep) until it holds, or fails after 10 s. */
async function waitFor(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** What a raw download saw: no status when the connection closed before the headers. */
interface Held {
  readonly request: ClientRequest;
  readonly result: Promise<{ status: number | undefined; body: Buffer; complete: boolean }>;
}

/** A download written to its own connection, whose answer the test reads when it wants to. */
function startDownload(token: string, attachmentId: string): Held {
  let request: ClientRequest | undefined;
  const result = new Promise<Awaited<Held['result']>>((resolve) => {
    let status: number | undefined;
    let complete = false;
    const chunks: Buffer[] = [];
    request = httpGet({
      host: '127.0.0.1',
      port: appPort(),
      path: `/attachments/${attachmentId}/content`,
      headers: { Cookie: cookie(token) },
      agent: false,
    });
    request.on('response', (response) => {
      status = response.statusCode;
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        complete = true;
      });
      response.on('error', () => undefined);
    });
    request.on('error', () => undefined);
    request.on('close', () => {
      resolve({ status, body: Buffer.concat(chunks), complete });
    });
  });
  if (request === undefined) throw new Error('The request was not started.');
  return { request, result };
}

describe('the download limit', () => {
  const inFlight = (): number => appGet(AttachmentDownloadService).downloadsInFlight;
  const open: Held[] = [];
  const bodies: PassThrough[] = [];

  /** The next `count` storage reads answer a body that stays open until the test ends it. */
  function holdStorageBodies(count: number): jest.SpyInstance {
    const get = jest.spyOn(appGet(StorageService), 'get');
    for (let index = 0; index < count; index += 1) {
      get.mockImplementationOnce(() => {
        const body = new PassThrough();
        bodies.push(body);
        return Promise.resolve({
          body,
          contentLength: 5,
          contentType: 'text/plain',
          contentRange: undefined,
        });
      });
    }
    return get;
  }

  /** Starts `count` downloads of the file and waits until every one holds a slot. */
  async function holdDownloads(token: string, attachmentId: string, count: number): Promise<void> {
    for (let index = 0; index < count; index += 1) open.push(startDownload(token, attachmentId));
    await waitFor(() => inFlight() === count, `${String(count)} downloads held`);
  }

  beforeEach(() => {
    downloadLimits.idleTimeoutMs = 60_000;
  });

  afterEach(async () => {
    for (const held of open.splice(0)) held.request.destroy();
    for (const body of bodies.splice(0)) body.destroy();
    await waitFor(() => inFlight() === 0, 'every slot to be freed');
  });

  it('the application wires 16 downloads per process and a 30 s idle timeout, without a test override', () => {
    expect(DEFAULT_DOWNLOAD_LIMITS).toEqual({ slots: 16, idleTimeoutMs: 30_000 });
    // The spec's own app replaces the provider, so the module's wiring is read directly.
    const providers = Reflect.getMetadata('providers', DiscussionModule) as {
      provide?: unknown;
      useValue?: unknown;
    }[];
    expect(providers.find((provider) => provider.provide === DOWNLOAD_LIMITS)?.useValue).toEqual({
      slots: 16,
      idleTimeoutMs: 30_000,
    });
  });

  it('with every slot held, the next authorised download answers DOWNLOAD_CAPACITY_REACHED without a storage call', async () => {
    const s = await setup();
    const file = await addFile(s);
    const get = holdStorageBodies(DEFAULT_DOWNLOAD_LIMITS.slots);
    await holdDownloads(s.owner.token, file.attachmentId, DEFAULT_DOWNLOAD_LIMITS.slots);
    expect(get).toHaveBeenCalledTimes(DEFAULT_DOWNLOAD_LIMITS.slots);

    const refused = await download(s.reviewer.token, file.attachmentId);
    expectRefused(refused, 'DOWNLOAD_CAPACITY_REACHED', 503);
    expect(get).toHaveBeenCalledTimes(DEFAULT_DOWNLOAD_LIMITS.slots);
    expect(inFlight()).toBe(DEFAULT_DOWNLOAD_LIMITS.slots);
  });

  it('a caller who may not read the file gets the read answer while every slot is held', async () => {
    const s = await setup();
    const file = await addFile(s);
    const purged = await addFile(s);
    await removeFile(s, purged);
    await fixtureClient().query(
      "UPDATE attachments SET state = 'PURGED', purged_at = now() WHERE id = $1",
      [purged.attachmentId],
    );
    holdStorageBodies(DEFAULT_DOWNLOAD_LIMITS.slots);
    await holdDownloads(s.owner.token, file.attachmentId, DEFAULT_DOWNLOAD_LIMITS.slots);

    const stranger = await workspaceActorIn(s.workspaceId, s.organizationId, 'none');
    expectRefused(await download(stranger.token, file.attachmentId), 'NOT_FOUND', 404);
    const deactivated = await workspaceActorIn(
      s.workspaceId,
      s.organizationId,
      'deactivated in workspace',
    );
    expectRefused(await download(deactivated.token, file.attachmentId), 'FORBIDDEN', 403);
    expectRefused(await download(s.owner.token, uuidv7()), 'NOT_FOUND', 404);
    expectRefused(await download(s.owner.token, purged.attachmentId), 'NOT_FOUND', 404);
  });

  it('an unsatisfiable range answers 416 while every slot is held', async () => {
    const s = await setup();
    const file = await addFile(s);
    holdStorageBodies(DEFAULT_DOWNLOAD_LIMITS.slots);
    await holdDownloads(s.owner.token, file.attachmentId, DEFAULT_DOWNLOAD_LIMITS.slots);
    const response = await download(s.owner.token, file.attachmentId, 'bytes=9999-');
    expectRefused(response, 'RANGE_NOT_SATISFIABLE', 416);
  });

  it('a finished download frees its slot', async () => {
    const s = await setup();
    const file = await addFile(s);
    holdStorageBodies(DEFAULT_DOWNLOAD_LIMITS.slots);
    await holdDownloads(s.owner.token, file.attachmentId, DEFAULT_DOWNLOAD_LIMITS.slots);
    expectRefused(
      await download(s.reviewer.token, file.attachmentId),
      'DOWNLOAD_CAPACITY_REACHED',
      503,
    );

    bodies[0]?.end('hello');
    // The bodies are handed out in the order the reads reached storage, not the order the requests
    // were started, so the one that finishes is whichever download owns the ended body.
    const finished = await Promise.race(open.map((held) => held.result));
    expect(finished).toMatchObject({ status: 200, complete: true });
    expect(finished.body.toString()).toBe('hello');
    await waitFor(() => inFlight() === DEFAULT_DOWNLOAD_LIMITS.slots - 1, 'the slot to be freed');

    expectServed(await download(s.reviewer.token, file.attachmentId), file);
  });

  it('a client that leaves frees its slot and closes the storage body', async () => {
    const s = await setup();
    const file = await addFile(s);
    holdStorageBodies(1);
    await holdDownloads(s.owner.token, file.attachmentId, 1);
    bodies[0]?.write('he');

    open[0]?.request.destroy();
    await waitFor(() => inFlight() === 0, 'the slot to be freed');
    await waitFor(() => bodies[0]?.destroyed === true, 'the storage body to be closed');
  });

  it('a client that leaves while the storage read is pending frees its slot, closes the storage body and logs no error', async () => {
    const s = await setup();
    const file = await addFile(s);
    const send = jest.spyOn(appGet(AttachmentDownloadService), 'send');
    const read = Promise.withResolvers<StoredObject>();
    const get = jest
      .spyOn(appGet(StorageService), 'get')
      .mockImplementationOnce(() => read.promise);
    const mark = logMark();
    open.push(startDownload(s.owner.token, file.attachmentId));
    await waitFor(() => get.mock.calls.length === 1, 'the storage read to start');
    expect(inFlight()).toBe(1);

    open[0]?.request.destroy();
    await waitFor(
      () => send.mock.calls[0]?.[3].destroyed === true,
      'the server to see the client leave',
    );
    const body = new PassThrough();
    bodies.push(body);
    read.resolve({ body, contentLength: 5, contentType: 'text/plain', contentRange: undefined });

    await waitFor(() => inFlight() === 0, 'the slot to be freed');
    await waitFor(() => body.destroyed, 'the storage body to be closed');
    expect(logged('http.exception', mark).filter((line) => Number(line.level) >= 50)).toEqual([]);
  });

  it.each(['sends nothing', 'sends part of the file'] as const)(
    'a body that %s for the idle timeout is ended and its storage body closed',
    async (behaviour) => {
      const s = await setup();
      const file = await addFile(s);
      downloadLimits.idleTimeoutMs = 1000;
      holdStorageBodies(1);
      await holdDownloads(s.owner.token, file.attachmentId, 1);
      if (behaviour === 'sends part of the file') bodies[0]?.write('he');

      const ended = await open[0]?.result;
      expect(ended?.complete).toBe(false);
      expect(ended?.status).toBe(behaviour === 'sends nothing' ? undefined : 200);
      await waitFor(() => bodies[0]?.destroyed === true, 'the storage body to be closed');
      await waitFor(() => inFlight() === 0, 'the slot to be freed');
    },
  );

  it('a storage failure before the first byte frees its slot', async () => {
    const s = await setup();
    const file = await addFile(s);
    jest
      .spyOn(appGet(StorageService), 'get')
      .mockRejectedValueOnce(new StorageUnavailable('FAILED'));
    expectRefused(await download(s.owner.token, file.attachmentId), 'STORAGE_UNAVAILABLE', 503);
    expect(inFlight()).toBe(0);
  });
});

it('no filename and no file content reaches a log line', () => {
  expectNoSecretLogged();
});
