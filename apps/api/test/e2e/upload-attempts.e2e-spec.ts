// Upload attempts through HTTP on real PostgreSQL and the Compose MinIO (FR-22, System Design
// §5.2): the bytes of a file go to the API, which checks the length and the headers, then the card
// and the uploader, then reads the body up to its declared length, detects its format and stores a
// temporary object at `uploads/cards/{cardId}/{attemptId}` with a STORED attempt row; a refused
// format leaves a REJECTED row and no object. Every refusal before the body is answered while the
// body is still unsent, on a raw socket, which proves the body was not waited for. Filenames and
// file contents are recorded secrets: none may reach a log line.
import { createConnection, type Socket } from 'node:net';
import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import {
  type ErrorCode,
  errorEnvelopeSchema,
  successEnvelopeSchema,
  uploadAttemptResultSchema,
} from '@workaholyx/contracts';
import type { Response, Test } from 'supertest';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import {
  UPLOAD_BODY_SLOTS,
  UploadAttemptsService,
} from '../../src/modules/discussion/upload-attempts.service';
import {
  authorizePurge,
  deletionScene,
  preparedCard,
  requestDeletion,
} from '../support/deletion-scene';
import {
  cardContextRef,
  insertAttachment,
  insertBoard,
  insertWorkspaceMembership,
} from '../support/fixtures';
import {
  account,
  actorIn,
  api,
  appGet,
  appPort,
  as,
  cookie,
  expectError,
  expectFields,
  expectLimited,
  expectNoSecretLogged,
  fixtureClient,
  INFO,
  logged,
  logMark,
  ownedWorkspace,
  rateLimiter,
  recordSecret,
  setupGovernanceApp,
  testDb,
  uniqueBoardName,
  WARN,
  WORKSPACE_ACTOR_STATES,
  type WorkspaceActor,
  type WorkspaceActorState,
  workspaceActorIn,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

const resultEnvelope = successEnvelopeSchema(uploadAttemptResultSchema);
const BUCKET = process.env.S3_BUCKET_ATTACHMENTS ?? '';
const SUPPORTED_FORMATS_MESSAGE =
  'The file format is not supported; supported formats: PDF, DOCX, TXT, XLSX, CSV, PNG, JPG/JPEG, WEBP, PPTX';

interface Setup {
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly boardId: string;
  readonly owner: WorkspaceActor;
  readonly assignee: WorkspaceActor;
  readonly reviewer: WorkspaceActor;
}

const makeEligible = (actor: WorkspaceActor, eligible = true) =>
  fixtureClient().query('UPDATE workspace_memberships SET reviewer_eligible = $2 WHERE id = $1', [
    actor.workspaceEpisodeId,
    eligible,
  ]);

async function setup(): Promise<Setup> {
  const { organizationId, workspaceId, owner } = await ownedWorkspace();
  const assignee = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  const reviewer = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  await makeEligible(reviewer);
  const boardId = await insertBoard(fixtureClient(), {
    workspaceId,
    createdByUserId: owner.userId,
    name: uniqueBoardName(),
  });
  return { organizationId, workspaceId, boardId, owner, assignee, reviewer };
}

/** A card of the owner, assigned to the assignee and reviewed by the reviewer. */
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

const filename = (extension: string): string => recordSecret(`file-${uuidv7()}.${extension}`);
/** Text bytes that hold a recorded secret, so a log line holding the content would be caught. */
const notes = (): Buffer => Buffer.from(`${recordSecret(`Notes ${uuidv7()}`)}\nline two\n`, 'utf8');
const pdf = (): Buffer =>
  Buffer.from(`%PDF-1.7\n${recordSecret(`Report ${uuidv7()}`)}\n`, 'latin1');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

/** A stored ZIP of empty entries with these names, enough for the OOXML check. */
function zip(names: readonly string[]): Buffer {
  const parts: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const name of names) {
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    parts.push(local, nameBytes);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

const upload = (
  token: string,
  cardId: string,
  name: string,
  bytes: Buffer,
  contentType = 'application/octet-stream',
) =>
  as(token)
    .post(`/cards/${cardId}/upload-attempts`)
    .query({ filename: name })
    .set('Content-Type', contentType)
    .send(bytes);

function expectStored(response: Response): {
  uploadAttemptId: string;
  expiresAt: string;
  sizeBytes: number;
  contentType: string;
} {
  expect(response.status).toBe(200);
  const parsed = resultEnvelope.parse(response.body);
  expect(parsed).toMatchObject({ errors: null, code: 'OK', status: 200 });
  return parsed.data;
}

interface AttemptRow {
  readonly id: string;
  readonly actor: string;
  readonly status: string;
  readonly key: string;
  readonly filename: string;
  readonly lifetime: number;
}

async function attemptsOf(cardId: string): Promise<AttemptRow[]> {
  return testDb().prisma.$queryRaw<AttemptRow[]>`
    SELECT id, actor_user_id AS actor, status::text AS status, temp_object_key AS key,
           declared_filename AS filename,
           extract(epoch FROM expires_at - created_at)::integer AS lifetime
      FROM upload_attempts WHERE card_id = ${cardId}::uuid ORDER BY created_at, id`;
}

const s3 = (): S3Client => appGet(S3Client);

/** The keys of every object under the card's temporary prefix. */
async function objectsOf(cardId: string): Promise<string[]> {
  const listed = await s3().send(
    new ListObjectsV2Command({ Bucket: BUCKET, Prefix: `uploads/cards/${cardId}/` }),
  );
  return (listed.Contents ?? []).map((item) => item.Key ?? '').sort();
}

async function objectAt(key: string): Promise<{ bytes: Buffer; contentType: string | undefined }> {
  const output = await s3().send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
  const bytes = Buffer.from((await output.Body?.transformToByteArray()) ?? []);
  return { bytes, contentType: output.ContentType };
}

async function cardState(cardId: string): Promise<{ version: number; attachments: number }> {
  const [row] = await testDb().prisma.$queryRaw<{ version: number; attachments: number }[]>`
    SELECT c.version::integer AS version,
           (SELECT count(*)::integer FROM attachments a WHERE a.card_id = c.id) AS attachments
      FROM cards c WHERE c.id = ${cardId}::uuid`;
  if (row === undefined) throw new Error('No such card.');
  return row;
}

/** Nothing of an upload exists for the card: no attempt row and no temporary object. */
async function expectNothingStored(cardId: string): Promise<void> {
  expect(await attemptsOf(cardId)).toEqual([]);
  expect(await objectsOf(cardId)).toEqual([]);
}

/** Polls an in-process condition (never a fixed sleep) until it holds, or fails after 10 s. */
async function waitFor(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const bodiesInFlight = (): number => appGet(UploadAttemptsService).bodiesInFlight;

interface RawResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

interface RawRequest {
  readonly socket: Socket;
  /** The first response on the connection. */
  readonly response: Promise<RawResponse>;
}

/**
 * Resolves once the server has closed the connection, which it does after a `Connection: close`
 * answer; fails after 5 s, destroying the socket so it does not keep the application open.
 */
function closedByServer(socket: Socket): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.closed) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('The server kept the connection open.'));
    }, 5_000);
    socket.on('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * A request written to a socket as given, so a test can send a header Node's clients would
 * correct, or only part of a body and keep the connection open.
 */
function rawUpload(
  token: string | null,
  cardId: string,
  name: string,
  headers: readonly string[],
  body: Buffer = Buffer.alloc(0),
  path = `/cards/${cardId}/upload-attempts`,
): RawRequest {
  const socket = createConnection({ host: '127.0.0.1', port: appPort() });
  const head = [
    `POST ${path}?filename=${encodeURIComponent(name)} HTTP/1.1`,
    'Host: 127.0.0.1',
    ...(token === null ? [] : [`Cookie: ${cookie(token)}`]),
    ...headers,
    '',
    '',
  ].join('\r\n');
  socket.write(Buffer.concat([Buffer.from(head, 'latin1'), body]));
  const response = new Promise<RawResponse>((resolve, reject) => {
    let data = Buffer.alloc(0);
    const parse = (): boolean => {
      const end = data.indexOf('\r\n\r\n');
      if (end < 0) return false;
      const [statusLine = '', ...lines] = data.subarray(0, end).toString('latin1').split('\r\n');
      const parsed = Object.fromEntries(
        lines.map((line) => {
          const colon = line.indexOf(':');
          return [line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()];
        }),
      );
      const length = Number(parsed['content-length'] ?? 0);
      if (data.length < end + 4 + length) return false;
      const text = data.subarray(end + 4, end + 4 + length).toString('utf8');
      resolve({
        status: Number(statusLine.split(' ')[1]),
        headers: parsed,
        body: text === '' ? undefined : (JSON.parse(text) as unknown),
      });
      return true;
    };
    socket.on('data', (chunk: Buffer) => {
      data = Buffer.concat([data, chunk]);
      parse();
    });
    socket.on('error', reject);
    socket.on('close', () => {
      if (!parse()) reject(new Error('The connection closed before a response.'));
    });
  });
  return { socket, response };
}

function expectRawError(
  response: RawResponse,
  code: ErrorCode,
  status: number,
  field: string | null = null,
): void {
  expect(response.status).toBe(status);
  const body = errorEnvelopeSchema.parse(response.body);
  expect(body).toMatchObject({ data: null, code, status });
  expect(body.errors[0]?.field ?? null).toBe(field);
}

/** Takes FR-16 steps in order, each by the holder of its assignment, at the current version. */
async function walk(
  s: Setup,
  cardId: string,
  steps: readonly ('start' | 'submit' | 'begin-review' | 'approve')[],
): Promise<void> {
  for (const step of steps) {
    const { version } = await cardState(cardId);
    const actor = step === 'begin-review' || step === 'approve' ? s.reviewer : s.assignee;
    const extra = step === 'submit' ? { workSummary: recordSecret(`Summary ${uuidv7()}`) } : {};
    const response = await as(actor.token)
      .post(`/cards/${cardId}/${step}`)
      .send({
        operationId: uuidv7(),
        expectedVersion: version,
        // The server refuses a token issued to another user than the sender.
        contextRef: await cardContextRef(fixtureClient(), actor.userId, cardId, { version }),
        ...extra,
      });
    expect(response.status).toBe(200);
  }
}

describe('a stored attempt (FR-22, System Design §5.2)', () => {
  it.each(['assignee', 'reviewer', 'owner'] as const)(
    'the %s uploads a file: the exact bytes at the temporary key, a STORED row for 15 minutes, no attachment, the card version kept',
    async (who) => {
      const s = await setup();
      const cardId = await newCard(s);
      const before = await cardState(cardId);
      const bytes = pdf();
      const name = filename('pdf');
      const mark = logMark();
      const result = expectStored(await upload(s[who].token, cardId, ` ${name}\t`, bytes));
      expect(result).toMatchObject({ sizeBytes: bytes.length, contentType: 'application/pdf' });
      const key = `uploads/cards/${cardId}/${result.uploadAttemptId}`;
      expect(await attemptsOf(cardId)).toEqual([
        {
          id: result.uploadAttemptId,
          actor: s[who].userId,
          status: 'STORED',
          key,
          filename: name,
          lifetime: 900,
        },
      ]);
      const [row] = await testDb().prisma.$queryRaw<{ expiresAt: Date }[]>`
        SELECT expires_at AS "expiresAt" FROM upload_attempts
         WHERE id = ${result.uploadAttemptId}::uuid`;
      expect(result.expiresAt).toBe(row?.expiresAt.toISOString());
      expect(await objectsOf(cardId)).toEqual([key]);
      const stored = await objectAt(key);
      expect(stored.bytes.equals(bytes)).toBe(true);
      expect(stored.contentType).toBe('application/pdf');
      expect(await cardState(cardId)).toEqual(before);
      expect(logged('attachment.upload', mark)).toEqual([
        expect.objectContaining({
          level: INFO,
          cardId,
          uploadAttemptId: result.uploadAttemptId,
          userId: s[who].userId,
          status: 'STORED',
          contentType: 'application/pdf',
          sizeBytes: bytes.length,
        }),
      ]);
    },
  );

  it.each([
    ['application/pdf', 'image/png'],
    ['text/plain', 'image/png'],
    ['image/png', 'image/png'],
  ])('stores the detected type, not the request Content-Type %s', async (declared, detected) => {
    const s = await setup();
    const cardId = await newCard(s);
    const result = expectStored(
      await upload(s.assignee.token, cardId, filename('png'), PNG, declared),
    );
    expect(result.contentType).toBe(detected);
    const stored = await objectAt(`uploads/cards/${cardId}/${result.uploadAttemptId}`);
    expect(stored.contentType).toBe(detected);
  });

  it.each([
    ['docx', zip(['[Content_Types].xml', 'word/document.xml'])],
    ['csv', Buffer.from('a,b\n1,2\n')],
    ['txt', notes()],
  ])('stores a %s file with its detected type', async (extension, bytes) => {
    const s = await setup();
    const cardId = await newCard(s);
    const types: Record<string, string> = {
      docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      csv: 'text/csv',
      txt: 'text/plain',
    };
    const result = expectStored(await upload(s.assignee.token, cardId, filename(extension), bytes));
    expect(result.contentType).toBe(types[extension]);
  });

  it('takes a file of exactly 10,000,000 bytes, and a card in progress (FR-22, D-16)', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(s, cardId, ['start']);
    const bytes = Buffer.alloc(10_000_000, 0x61);
    const result = expectStored(await upload(s.assignee.token, cardId, filename('txt'), bytes));
    expect(result.sizeBytes).toBe(10_000_000);
    const [key] = await objectsOf(cardId);
    const head = await s3().send(
      new GetObjectCommand({ Bucket: BUCKET, Key: key, Range: 'bytes=0-0' }),
    );
    expect(head.ContentRange).toBe('bytes 0-0/10000000');
    await head.Body?.transformToByteArray();
  });

  it('a filename of 255 code points after trimming is kept, characters beyond the BMP counting once', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const name = `${'\u{1f600}'.repeat(251)}.txt`;
    expectStored(await upload(s.assignee.token, cardId, `  ${name}  `, notes()));
    expect((await attemptsOf(cardId))[0]?.filename).toBe(name);
  });

  it('a card with four active files and a removed one takes a fifth upload attempt: only active files take a slot', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    for (let index = 0; index < 4; index += 1) await insertAttachment(fixtureClient(), { cardId });
    await insertAttachment(fixtureClient(), { cardId, state: 'REMOVED', withRemoval: true });
    expectStored(await upload(s.assignee.token, cardId, filename('txt'), notes()));
  });
});

describe('a refused format', () => {
  it.each([
    ['an unknown signature', 'png', Buffer.from('GIF89a\u0000\u0001', 'latin1')],
    ['a mismatched extension', 'pdf', PNG],
    ['a ZIP without the OOXML entries', 'docx', zip(['readme.txt'])],
    ['text with a control character', 'txt', Buffer.from('a\u0007b\n')],
  ])(
    '%s: 415 naming the nine formats, a REJECTED row and no object',
    async (_case, extension, bytes) => {
      const s = await setup();
      const cardId = await newCard(s);
      const name = filename(extension);
      const mark = logMark();
      const response = await upload(s.assignee.token, cardId, name, bytes);
      expectError(response, 'FILE_TYPE_NOT_SUPPORTED', 415);
      expect(errorEnvelopeSchema.parse(response.body).errors).toEqual([
        { code: 'FILE_TYPE_NOT_SUPPORTED', field: null, message: SUPPORTED_FORMATS_MESSAGE },
      ]);
      const [row] = await attemptsOf(cardId);
      expect(await attemptsOf(cardId)).toEqual([
        {
          id: row?.id,
          actor: s.assignee.userId,
          status: 'REJECTED',
          key: `uploads/cards/${cardId}/${String(row?.id)}`,
          filename: name,
          lifetime: 900,
        },
      ]);
      expect(await objectsOf(cardId)).toEqual([]);
      expect(logged('attachment.upload', mark)).toEqual([
        expect.objectContaining({
          level: WARN,
          status: 'REJECTED',
          contentType: null,
          uploadAttemptId: row?.id,
          sizeBytes: bytes.length,
        }),
      ]);
    },
  );
});

describe('the length and the headers, before the card is read', () => {
  it.each(['10000001', '9999999999999999', '10000000000000000'])(
    'a declared length of %s answers 413 with no byte sent, and closes the connection',
    async (length) => {
      const s = await setup();
      const cardId = await newCard(s);
      const { socket, response } = rawUpload(s.assignee.token, cardId, filename('txt'), [
        `Content-Length: ${length}`,
      ]);
      const answer = await response;
      expectRawError(answer, 'FILE_TOO_LARGE', 413);
      expect(answer.headers.connection).toBe('close');
      socket.destroy();
      await expectNothingStored(cardId);
    },
  );

  it.each([
    [
      'no length: a chunked body',
      ['Transfer-Encoding: chunked'],
      Buffer.from('3\r\nabc\r\n0\r\n\r\n'),
    ],
    ['an empty body', ['Content-Length: 0'], Buffer.alloc(0)],
  ])('%s answers 400 headers.content-length', async (_case, headers, body) => {
    const s = await setup();
    const cardId = await newCard(s);
    const { socket, response } = rawUpload(
      s.assignee.token,
      cardId,
      filename('txt'),
      headers,
      body,
    );
    expectRawError(await response, 'VALIDATION_ERROR', 400, 'headers.content-length');
    socket.destroy();
    await expectNothingStored(cardId);
  });

  it('a content coding answers 400 headers.content-encoding; identity is no coding', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    for (const coding of ['gzip', 'zstd', 'identity, gzip']) {
      const response = await upload(s.assignee.token, cardId, filename('txt'), notes()).set(
        'Content-Encoding',
        coding,
      );
      expectFields(response, ['headers.content-encoding']);
    }
    await expectNothingStored(cardId);
    expectStored(
      await upload(s.assignee.token, cardId, filename('txt'), notes()).set(
        'Content-Encoding',
        'Identity',
      ),
    );
  });

  it.each([
    ['application/json', Buffer.from('{"a":1}')],
    ['application/x-www-form-urlencoded', Buffer.from('a=1')],
  ])(
    'a %s body, already read by the global parser, answers 400 headers.content-type',
    async (type, bytes) => {
      const s = await setup();
      const cardId = await newCard(s);
      expectFields(await upload(s.assignee.token, cardId, filename('txt'), bytes, type), [
        'headers.content-type',
      ]);
      await expectNothingStored(cardId);
    },
  );

  // Every refusal the global JSON and form parsers raise with 413 or 415: a body over the limit,
  // more form parameters than they take, an unknown content coding, a charset they do not read.
  // Each is the client's input, so it answers 400 about the part at fault, never 500, with or
  // without a session. The parser reads a body off before it refuses it.
  const PARSER_REFUSALS: [string, string, Buffer, string | undefined, string][] = [
    [
      'a body over its limit',
      'application/json',
      Buffer.from(`{"name":"${'a'.repeat(200_000)}"}`),
      undefined,
      'body',
    ],
    [
      'more than 1,000 form parameters',
      'application/x-www-form-urlencoded',
      Buffer.from(Array.from({ length: 1_001 }, (_, index) => `p${String(index)}=1`).join('&')),
      undefined,
      'body',
    ],
    [
      'an unknown content coding',
      'application/json',
      Buffer.from('{"a":1}'),
      'x-unknown',
      'headers.content-encoding',
    ],
    [
      'a charset it does not read',
      'application/json; charset=latin1',
      Buffer.from('{"a":1}'),
      undefined,
      'headers.content-type',
    ],
  ];
  const withCoding = (request: Test, coding: string | undefined): Test =>
    coding === undefined ? request : request.set('Content-Encoding', coding);

  it.each(PARSER_REFUSALS)(
    'the global parser refusing %s answers 400 on the upload route and stores nothing',
    async (_case, type, bytes, coding, field) => {
      const s = await setup();
      const cardId = await newCard(s);
      const mark = logMark();
      const request = upload(s.assignee.token, cardId, filename('txt'), bytes, type);
      expectFields(await withCoding(request, coding), [field]);
      expect(logged('http.exception', mark)).toMatchObject([
        { level: WARN, code: 'VALIDATION_ERROR', status: 400 },
      ]);
      await expectNothingStored(cardId);
    },
  );

  // The parsers run before the session guard, so a session route called without one answers 400.
  it.each(PARSER_REFUSALS)(
    'the global parser refusing %s answers 400, not 401, on the upload route without a session',
    async (_case, type, bytes, coding, field) => {
      const request = api()
        .post(`/cards/${uuidv7()}/upload-attempts`)
        .query({ filename: filename('txt') })
        .set('Content-Type', type);
      expectFields(await withCoding(request, coding).send(bytes), [field]);
    },
  );

  it.each(PARSER_REFUSALS)(
    'the global parser refusing %s answers 400 on a route without a session',
    async (_case, type, bytes, coding, field) => {
      const mark = logMark();
      const request = api().post('/auth/login').set('Content-Type', type);
      expectFields(await withCoding(request, coding).send(bytes), [field]);
      expect(logged('http.exception', mark)).toMatchObject([
        { level: WARN, code: 'VALIDATION_ERROR', status: 400 },
      ]);
    },
  );

  it('a JSON body declaring more than 10,000,000 bytes is read off by the global parser and answers 400 body, not 413', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const response = await upload(
      s.assignee.token,
      cardId,
      filename('txt'),
      Buffer.alloc(10_000_001, 0x20),
      'application/json',
    );
    expectFields(response, ['body']);
    await expectNothingStored(cardId);
  });

  it('a length Node cannot read (2^64) is answered by Node itself with a plain 400', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const { socket, response } = rawUpload(s.assignee.token, cardId, filename('txt'), [
      'Content-Length: 18446744073709551616',
    ]);
    const answer = await response;
    expect(answer.status).toBe(400);
    expect(answer.body).toBeUndefined();
    await closedByServer(socket);
    await expectNothingStored(cardId);
  });

  it.each([
    ['missing', undefined],
    ['blank', '   '],
    ['256 code points after trimming', `${'a'.repeat(252)}.txt`],
    ['a slash', 'dir/notes.txt'],
    ['a backslash', 'dir\\notes.txt'],
    ['a control character', 'notes\u0007.txt'],
    ['a C1 control character', 'notes\u0085x.txt'],
  ])('a filename that is %s answers 400 query.filename', async (_case, name) => {
    const s = await setup();
    const cardId = await newCard(s);
    const request = as(s.assignee.token)
      .post(`/cards/${cardId}/upload-attempts`)
      .set('Content-Type', 'application/octet-stream');
    const response = await (name === undefined ? request : request.query({ filename: name })).send(
      notes(),
    );
    expectFields(response, ['query.filename']);
    await expectNothingStored(cardId);
  });

  it('an unknown query field is refused', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const response = await as(s.assignee.token)
      .post(`/cards/${cardId}/upload-attempts`)
      .query({ filename: filename('txt'), other: '1' })
      .set('Content-Type', 'application/octet-stream')
      .send(notes());
    expectError(response, 'VALIDATION_ERROR', 400);
    await expectNothingStored(cardId);
  });
});

describe('the body', () => {
  it('a body that ends before its declared length stores nothing and frees its slot', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const { socket, response } = rawUpload(
      s.assignee.token,
      cardId,
      filename('txt'),
      ['Content-Length: 100'],
      Buffer.from('only ten b'),
    );
    response.catch(() => undefined);
    await waitFor(() => bodiesInFlight() === 1, 'the body to be read');
    socket.destroy();
    await waitFor(() => bodiesInFlight() === 0, 'the slot to be freed');
    await expectNothingStored(cardId);
  });

  // Node's parser ends a body at its Content-Length and reads the rest as the next request, which
  // is malformed: Node closes the connection. Bytes past the declared length never become part of
  // the file. Sent in one write, before the card is read, they end the connection while the body
  // is read, and the attempt is refused like a short body.
  it('a surplus sent with the body ends the connection: the attempt is refused and stores nothing', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const mark = logMark();
    const { socket, response } = rawUpload(
      s.assignee.token,
      cardId,
      filename('txt'),
      ['Content-Length: 10'],
      Buffer.from('0123456789 and these bytes come after the declared length'),
    );
    response.catch(() => undefined);
    await waitFor(() => logged('http.exception', mark).length === 1, 'the refusal');
    socket.destroy();
    expect(logged('http.exception', mark)).toMatchObject([
      { code: 'VALIDATION_ERROR', status: 400 },
    ]);
    expect(logged('attachment.upload', mark)).toEqual([]);
    await expectNothingStored(cardId);
  });

  it('a surplus that arrives after the answer is refused as the next request: the declared bytes are the upload', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const bytes = notes();
    const { socket, response } = rawUpload(
      s.assignee.token,
      cardId,
      filename('txt'),
      [`Content-Length: ${String(bytes.length)}`],
      bytes,
    );
    const answer = await response;
    expect(answer.status).toBe(200);
    const { uploadAttemptId } = resultEnvelope.parse(answer.body).data;
    let next = '';
    socket.on('data', (chunk: Buffer) => {
      next += chunk.toString('latin1');
    });
    socket.write(Buffer.from('surplus bytes past the declared length\r\n\r\n'));
    await closedByServer(socket);
    expect(next.startsWith('HTTP/1.1 400')).toBe(true);
    expect((await attemptsOf(cardId)).map((row) => row.status)).toEqual(['STORED']);
    expect((await objectAt(`uploads/cards/${cardId}/${uploadAttemptId}`)).bytes).toEqual(bytes);
  });
});

describe('a large surplus sent with the body', () => {
  // The body reader may finish the declared bytes before Node reads the surplus, so the attempt can
  // be stored while the client receives Node's 400 for the surplus, or refused when the connection
  // ends first. Either way nothing past the declared length is stored.
  it('whatever the timing, stores at most the declared bytes', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const declared = Buffer.alloc(3_000_000, 0x61);
    const { socket, response } = rawUpload(
      s.assignee.token,
      cardId,
      filename('txt'),
      [`Content-Length: ${String(declared.length)}`],
      Buffer.concat([declared, Buffer.from('surplus past the declared length\r\n\r\n')]),
    );
    response.catch(() => undefined);
    await closedByServer(socket);
    await waitFor(() => bodiesInFlight() === 0, 'the body to be done with');
    const rows = await attemptsOf(cardId);
    expect(rows.length).toBeLessThanOrEqual(1);
    for (const row of rows) {
      expect(row.status).toBe('STORED');
      expect((await objectAt(row.key)).bytes.equals(declared)).toBe(true);
    }
    if (rows.length === 0) expect(await objectsOf(cardId)).toEqual([]);
  });
});

describe('every refusal before the handler closes the connection, so the unread body is not received', () => {
  interface Refusal {
    readonly name: string;
    readonly send: (s: Setup, cardId: string) => Promise<RawRequest>;
    readonly code: ErrorCode;
    readonly status: number;
    readonly field: string | null;
  }
  const length = ['Content-Length: 100'];
  const REFUSALS: Refusal[] = [
    {
      name: 'no session',
      send: (_s, cardId) => Promise.resolve(rawUpload(null, cardId, filename('txt'), length)),
      code: 'UNAUTHENTICATED',
      status: 401,
      field: null,
    },
    {
      name: 'an unverified account',
      send: async (_s, cardId) =>
        rawUpload((await account()).token, cardId, filename('txt'), length),
      code: 'EMAIL_NOT_VERIFIED',
      status: 403,
      field: null,
    },
    {
      name: 'another Origin',
      send: (s, cardId) =>
        Promise.resolve(
          rawUpload(s.assignee.token, cardId, filename('txt'), [
            ...length,
            'Origin: https://other.example.test',
          ]),
        ),
      code: 'FORBIDDEN',
      status: 403,
      field: null,
    },
    {
      name: 'the hourly limit reached',
      send: (s, cardId) => {
        for (let count = 0; count < 60; count += 1) {
          rateLimiter().consume('attachment.upload', s.assignee.userId, 60, 3600);
        }
        return Promise.resolve(rawUpload(s.assignee.token, cardId, filename('txt'), length));
      },
      code: 'RATE_LIMITED',
      status: 429,
      field: null,
    },
    {
      name: 'an invalid filename',
      send: (s, cardId) =>
        Promise.resolve(rawUpload(s.assignee.token, cardId, 'dir/notes.txt', length)),
      code: 'VALIDATION_ERROR',
      status: 400,
      field: 'query.filename',
    },
    {
      name: 'an invalid card ID',
      send: (s) =>
        Promise.resolve(rawUpload(s.assignee.token, 'not-an-id', filename('txt'), length)),
      code: 'VALIDATION_ERROR',
      status: 400,
      field: 'params.cardId',
    },
    {
      name: 'a chunked body',
      send: (s, cardId) =>
        Promise.resolve(
          rawUpload(s.assignee.token, cardId, filename('txt'), ['Transfer-Encoding: chunked']),
        ),
      code: 'VALIDATION_ERROR',
      status: 400,
      field: 'headers.content-length',
    },
    {
      name: 'a content coding',
      send: (s, cardId) =>
        Promise.resolve(
          rawUpload(s.assignee.token, cardId, filename('txt'), [
            ...length,
            'Content-Encoding: gzip',
          ]),
        ),
      code: 'VALIDATION_ERROR',
      status: 400,
      field: 'headers.content-encoding',
    },
  ];

  it.each([
    ['a trailing slash', (cardId: string) => `/cards/${cardId}/upload-attempts/`],
    ['upper case', (cardId: string) => `/Cards/${cardId}/Upload-Attempts`],
  ])(
    'the route spelled with %s is the same route: the refusal closes the connection',
    async (_case, pathOf) => {
      const s = await setup();
      const cardId = await newCard(s);
      const { socket, response } = rawUpload(
        null,
        cardId,
        filename('txt'),
        ['Content-Length: 100'],
        Buffer.alloc(0),
        pathOf(cardId),
      );
      const answer = await response;
      expectRawError(answer, 'UNAUTHENTICATED', 401);
      expect(answer.headers.connection).toBe('close');
      await closedByServer(socket);
    },
  );

  it.each(REFUSALS)('$name: refused with no byte of the body sent', async (refusal) => {
    const s = await setup();
    const cardId = await newCard(s);
    const { socket, response } = await refusal.send(s, cardId);
    const answer = await response;
    expectRawError(answer, refusal.code, refusal.status, refusal.field);
    expect(answer.headers.connection).toBe('close');
    await closedByServer(socket);
    await expectNothingStored(cardId);
  });
});

describe('every caller of the authorization matrix (FR-10, FR-22)', () => {
  const UPLOAD: Record<WorkspaceActorState, [number, ErrorCode | 'OK']> = {
    none: [404, 'NOT_FOUND'],
    'organization member': [404, 'NOT_FOUND'],
    'deactivated organization member': [404, 'NOT_FOUND'],
    'ended in workspace': [404, 'NOT_FOUND'],
    'deactivated in workspace': [403, 'FORBIDDEN'],
    'deactivated in organization': [403, 'FORBIDDEN'],
    'workspace member': [403, 'FORBIDDEN'],
    'workspace owner': [200, 'OK'],
    'organization owner': [403, 'FORBIDDEN'],
    'other workspace owner': [404, 'NOT_FOUND'],
  };

  it.each(WORKSPACE_ACTOR_STATES)(
    'a caller who is %s gets the cell, before the body is sent',
    async (state) => {
      const s = await setup();
      const caller = await workspaceActorIn(s.workspaceId, s.organizationId, state);
      const [status, code] = UPLOAD[state];
      const cardId = await newCard(s);
      if (code === 'OK') {
        expectStored(await upload(caller.token, cardId, filename('txt'), notes()));
        return;
      }
      const { socket, response } = rawUpload(caller.token, cardId, filename('txt'), [
        'Content-Length: 100',
      ]);
      const answer = await response;
      expectRawError(answer, code, status);
      expect(answer.headers.connection).toBe('close');
      socket.destroy();
      await expectNothingStored(cardId);
    },
  );

  it('an unknown card answers 404, no session 401 and an unverified account 403', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    expectError(await upload(s.owner.token, uuidv7(), filename('txt'), notes()), 'NOT_FOUND', 404);
    const unverified = await account();
    const send = (agent: ReturnType<typeof api>) =>
      agent
        .post(`/cards/${cardId}/upload-attempts`)
        .query({ filename: filename('txt') })
        .set('Content-Type', 'application/octet-stream')
        .send(notes());
    expectError(await send(api()), 'UNAUTHENTICATED', 401);
    expectError(
      await send(api()).set('Cookie', cookie(unverified.token)),
      'EMAIL_NOT_VERIFIED',
      403,
    );
    await expectNothingStored(cardId);
  });
});

describe('the authority beneath the matrix (FR-21)', () => {
  it('a replaced assignee and reviewer lose the right to upload; the people who replaced them have it', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const assignee = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
    const reviewer = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
    await makeEligible(reviewer);
    await fixtureClient().query(
      'UPDATE cards SET assignee_user_id = $2, reviewer_user_id = $3 WHERE id = $1',
      [cardId, assignee.userId, reviewer.userId],
    );
    for (const replaced of [s.assignee, s.reviewer]) {
      const { socket, response } = rawUpload(replaced.token, cardId, filename('txt'), [
        'Content-Length: 100',
      ]);
      expectRawError(await response, 'FORBIDDEN', 403);
      socket.destroy();
    }
    await expectNothingStored(cardId);
    expectStored(await upload(assignee.token, cardId, filename('txt'), notes()));
    expectStored(await upload(reviewer.token, cardId, filename('txt'), notes()));
  });

  it('an Organization Owner uploads as their workspace episode: refused as a member, taken as an owner', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const episodeOf = async (role: 'MEMBER' | 'OWNER') => {
      const owner = await actorIn(s.organizationId, 'owner');
      await insertWorkspaceMembership(fixtureClient(), {
        workspaceId: s.workspaceId,
        organizationId: s.organizationId,
        userId: owner.userId,
        organizationMembershipId: owner.episodeId ?? undefined,
        role,
      });
      return owner;
    };
    const member = await episodeOf('MEMBER');
    const { socket, response } = rawUpload(member.token, cardId, filename('txt'), [
      'Content-Length: 100',
    ]);
    expectRawError(await response, 'FORBIDDEN', 403);
    socket.destroy();
    await expectNothingStored(cardId);
    expectStored(await upload((await episodeOf('OWNER')).token, cardId, filename('txt'), notes()));
  });
});

describe('the card, before the body is read', () => {
  /** Sends the headers and a tenth of the body; the answer arrives without the rest. */
  async function refusedEarly(token: string, cardId: string): Promise<RawResponse> {
    const { socket, response } = rawUpload(
      token,
      cardId,
      filename('txt'),
      ['Content-Length: 100'],
      Buffer.from('only ten b'),
    );
    const answer = await response;
    expect(answer.headers.connection).toBe('close');
    socket.destroy();
    expect(bodiesInFlight()).toBe(0);
    return answer;
  }

  const archive = (s: Setup) =>
    fixtureClient().query(
      `UPDATE boards SET status = 'ARCHIVED', archived_at = now(), archived_by_user_id = $2
        WHERE id = $1`,
      [s.boardId, s.owner.userId],
    );

  it.each([
    ['AWAITING_REVIEW', ['start', 'submit']],
    ['IN_REVIEW', ['start', 'submit', 'begin-review']],
    ['DONE', ['start', 'submit', 'begin-review', 'approve']],
    ['CANCELLED', []],
  ] as const)(
    'a card %s answers ATTACHMENTS_LOCKED to everyone who may upload (FR-22)',
    async (status, steps) => {
      const s = await setup();
      const cardId = await newCard(s);
      if (status === 'CANCELLED') {
        const cancel = await as(s.owner.token)
          .post(`/cards/${cardId}/cancel`)
          .send({
            operationId: uuidv7(),
            expectedVersion: 0,
            contextRef: await cardContextRef(fixtureClient(), s.owner.userId, cardId, {
              version: 0,
            }),
            reason: recordSecret(`R ${uuidv7()}`),
          });
        expect(cancel.status).toBe(200);
      } else {
        await walk(s, cardId, steps);
      }
      const [row] = await testDb().prisma.$queryRaw<{ status: string }[]>`
      SELECT status::text AS status FROM cards WHERE id = ${cardId}::uuid`;
      expect(row?.status).toBe(status);
      for (const actor of [s.owner, s.assignee, s.reviewer]) {
        expectRawError(await refusedEarly(actor.token, cardId), 'ATTACHMENTS_LOCKED', 409);
      }
      await expectNothingStored(cardId);
    },
  );

  it('an archived board answers BOARD_ARCHIVED, after the authority', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await archive(s);
    expectRawError(await refusedEarly(s.owner.token, cardId), 'BOARD_ARCHIVED', 409);
    const member = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
    expectRawError(await refusedEarly(member.token, cardId), 'FORBIDDEN', 403);
    await expectNothingStored(cardId);
  });

  it('a pending workspace answers WORKSPACE_NOT_ACTIVE, before the board', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await archive(s);
    await fixtureClient().query(
      `UPDATE workspaces SET status = 'PENDING_ACTIVATION', activated_at = NULL WHERE id = $1`,
      [s.workspaceId],
    );
    expectRawError(await refusedEarly(s.assignee.token, cardId), 'WORKSPACE_NOT_ACTIVE', 409);
    await expectNothingStored(cardId);
  });

  it('a card with an assignment on hold answers ASSIGNMENT_ON_HOLD, before its status (FR-20)', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await makeEligible(s.reviewer, false);
    const detail = await as(s.owner.token).get(`/cards/${cardId}`);
    expect((detail.body as { data: { heldRoles: string[] } }).data.heldRoles).toEqual(['REVIEWER']);
    expectRawError(await refusedEarly(s.assignee.token, cardId), 'ASSIGNMENT_ON_HOLD', 409);
    expectRawError(await refusedEarly(s.owner.token, cardId), 'ASSIGNMENT_ON_HOLD', 409);
    await expectNothingStored(cardId);
  });

  it('a card with five active files answers ATTACHMENT_LIMIT_REACHED', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    for (let index = 0; index < 5; index += 1) await insertAttachment(fixtureClient(), { cardId });
    const before = await attemptsOf(cardId);
    expectRawError(await refusedEarly(s.assignee.token, cardId), 'ATTACHMENT_LIMIT_REACHED', 409);
    expect(await attemptsOf(cardId)).toEqual(before);
    expect(await objectsOf(cardId)).toEqual([]);
  });

  // The purge drains the card's attempts before it deletes their objects
  // (System Design §5.4.2 steps 3 and 4), so no attempt may start after the authorization.
  it('a card whose purge is authorized answers CARD_BEING_DELETED to the owner and the assignee before any byte of the body, after the authority', async () => {
    const d = await deletionScene();
    const card = await preparedCard(d);
    expect((await requestDeletion(d, card.cardId)).status).toBe(200);
    await authorizePurge(card.cardId);
    const attempts = await attemptsOf(card.cardId);
    const objects = await objectsOf(card.cardId);

    for (const actor of [d.owner, d.assignee]) {
      // Headers only: the answer arrives although none of the declared body was sent.
      const { socket, response } = rawUpload(actor.token, card.cardId, filename('txt'), [
        'Content-Length: 100',
      ]);
      // Bounded: an API that waited for the body would never answer, and the open socket would
      // keep the application from closing.
      const timer = setTimeout(() => socket.destroy(), 5_000);
      const answer = await response.finally(() => {
        clearTimeout(timer);
        socket.destroy();
      });
      expectRawError(answer, 'CARD_BEING_DELETED', 409);
      expect(answer.headers.connection).toBe('close');
    }
    expect(bodiesInFlight()).toBe(0);
    // A member who may not upload to the card does not learn that it is being deleted.
    const member = await workspaceActorIn(d.workspaceId, d.organizationId, 'workspace member');
    expectRawError(await refusedEarly(member.token, card.cardId), 'FORBIDDEN', 403);
    expect(await attemptsOf(card.cardId)).toEqual(attempts);
    expect(await objectsOf(card.cardId)).toEqual(objects);
  });

  it('a card being deleted answers its hold and its status first, and CARD_BEING_DELETED before a full card', async () => {
    const d = await deletionScene();
    const card = await preparedCard(d);
    expect((await requestDeletion(d, card.cardId)).status).toBe(200);
    await authorizePurge(card.cardId);
    // The prepared card holds one active file: four more fill it.
    for (let index = 0; index < 4; index += 1) {
      await insertAttachment(fixtureClient(), { cardId: card.cardId });
    }
    expectRawError(await refusedEarly(d.assignee.token, card.cardId), 'CARD_BEING_DELETED', 409);

    await makeEligible(d.reviewer, false);
    expectRawError(await refusedEarly(d.owner.token, card.cardId), 'ASSIGNMENT_ON_HOLD', 409);
    await makeEligible(d.reviewer);

    // Written directly: no command passes a card whose purge is authorized.
    await fixtureClient().query(`UPDATE cards SET status = 'AWAITING_REVIEW' WHERE id = $1`, [
      card.cardId,
    ]);
    expectRawError(await refusedEarly(d.owner.token, card.cardId), 'ATTACHMENTS_LOCKED', 409);
  });

  it('a card whose deletion is only pending still takes a new attempt; finalization holds it', async () => {
    const d = await deletionScene();
    const card = await preparedCard(d);
    expect((await requestDeletion(d, card.cardId)).status).toBe(200);

    const stored = expectStored(
      await upload(d.assignee.token, card.cardId, filename('txt'), notes()),
    );

    expect(await objectsOf(card.cardId)).toContain(
      `uploads/cards/${card.cardId}/${stored.uploadAttemptId}`,
    );
  });
});

describe('the limits', () => {
  it('attachment.upload allows 60 attempts an hour per account, refused ones included', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    for (let count = 0; count < 59; count += 1) {
      rateLimiter().consume('attachment.upload', s.assignee.userId, 60, 3600);
    }
    expectError(
      await upload(s.assignee.token, cardId, filename('pdf'), notes()),
      'FILE_TYPE_NOT_SUPPORTED',
      415,
    );
    const rejected = await attemptsOf(cardId);
    expect(rejected.map((row) => row.status)).toEqual(['REJECTED']);
    expectLimited(await upload(s.assignee.token, cardId, filename('txt'), notes()), 3600);
    expect(await attemptsOf(cardId)).toEqual(rejected);
    expectStored(await upload(s.reviewer.token, cardId, filename('txt'), notes()));
  });

  it(`holds at most ${String(UPLOAD_BODY_SLOTS)} bodies at once: the next answers UPLOAD_CAPACITY_REACHED, and a finished body frees its slot`, async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const held = Array.from({ length: 4 }, () =>
      rawUpload(
        s.assignee.token,
        cardId,
        filename('txt'),
        ['Content-Length: 20'],
        Buffer.from('first half'),
      ),
    );
    await waitFor(() => bodiesInFlight() === 4, 'four bodies held');
    const fifth = await upload(s.reviewer.token, cardId, filename('txt'), notes());
    expectError(fifth, 'UPLOAD_CAPACITY_REACHED', 503);
    expect(fifth.headers.connection).toBe('close');
    expect(await attemptsOf(cardId)).toEqual([]);

    const [first, ...rest] = held;
    first?.socket.write(Buffer.from(' and done'));
    first?.socket.write(Buffer.from('\n'));
    const finished = await first?.response;
    expect(finished?.status).toBe(200);
    await waitFor(() => bodiesInFlight() === 3, 'the finished body to free its slot');
    expectStored(await upload(s.reviewer.token, cardId, filename('txt'), notes()));

    for (const request of rest) {
      request.response.catch(() => undefined);
      request.socket.destroy();
    }
    first?.socket.destroy();
    await waitFor(() => bodiesInFlight() === 0, 'every slot to be freed');
    expect((await attemptsOf(cardId)).map((row) => row.status)).toEqual(['STORED', 'STORED']);
  });
});

it('no filename and no file content reaches a log line', () => {
  expectNoSecretLogged();
});
