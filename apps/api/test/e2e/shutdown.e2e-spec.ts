// Graceful shutdown and forced kill (System Design §9.2 V-15) on the built API and worker started
// as separate processes (api-process.ts). The in-process barrier cannot reach a child, so each
// test holds the child with a controlled dependency instead: a transaction of this test whose
// uncommitted row or row lock the child's statement waits on, as PostgreSQL shows, an SMTP
// server of this test that holds its reply, or a proxy of this test in front of MinIO that holds
// a storage answer. Every outcome is read from PostgreSQL after the
// process has ended.
//
// No test sleeps: a lease expires by an UPDATE in database time, and every wait polls a state
// (a log line, a lock wait, a job row) with a deadline.
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { successEnvelopeSchema } from '@workaholyx/contracts';
import { Client } from 'pg';
import request, { type Response } from 'supertest';
import { z } from 'zod';
import { parseEnvironment } from '../../src/common/config/config.module';
import { CONFIGURED_VALUES } from '../../src/common/config/configured-values';
import { runInTransaction } from '../../src/common/database/transaction';
import { WORKER_READINESS_FILE } from '../../src/common/health/worker-readiness';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { issueAuthToken } from '../../src/modules/identity/auth-tokens';
import { authEmailJob, enqueueJob } from '../../src/modules/jobs/job-queue';
import {
  type Account,
  api,
  cookie,
  lockWaiterPid,
  setupAccountsApp,
  testDb,
  verifiedAccount,
} from '../support/accounts-app';
import {
  API_PROCESS_APPLICATION_NAME,
  type ApiProcess,
  BUILD_AND_START_TIMEOUT_MS,
  buildApi,
  startApiProcess,
  startWorkerProcess,
  WORKER_PROCESS_APPLICATION_NAME,
  type WorkerProcess,
} from '../support/api-process';
import { backendActivity, waitUntilBlocked } from '../support/barrier';
import {
  cardContextRef,
  insertAttachment,
  insertBoard,
  insertCardChange,
  insertWorkspace,
  insertWorkspaceMembership,
} from '../support/fixtures';

setupAccountsApp();

const resultEnvelope = successEnvelopeSchema(
  z.strictObject({ cardId: z.uuid(), version: z.number().int() }),
);
/** Obviously fake; the Message-ID's domain comes from it. */
const MAIL_FROM = 'workaholyx@example.test';
const SHUTDOWN_TEST_TIMEOUT_MS = 60_000;
/** The key ring the worker child inherits from this process's environment. */
const ENVIRONMENT = parseEnvironment(process.env);
const EMAILED_TOKEN_KEYS = ENVIRONMENT.emailedTokenKeys;
// Node's default keep-alive timeout, which the API does not change.
const KEEP_ALIVE_TIMEOUT_MS = 5_000;

let client: Client;
let user: Account;
/** Every child started, so that afterAll ends one a failed test left running. */
const children: (ApiProcess | WorkerProcess)[] = [];
const cleanups: (() => Promise<void>)[] = [];

beforeAll(async () => {
  client = new Client({ connectionString: testDb().url, application_name: 'workaholyx-shutdown' });
  await client.connect();
  user = await verifiedAccount();
  await buildApi();
}, BUILD_AND_START_TIMEOUT_MS);

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

afterAll(async () => {
  try {
    for (const child of children.splice(0)) await child.kill();
    // A killed worker leaves its readiness file behind.
    await rm(WORKER_READINESS_FILE, { force: true });
  } finally {
    await client.end();
  }
}, BUILD_AND_START_TIMEOUT_MS);

async function apiChild(env: Record<string, string> = {}): Promise<ApiProcess> {
  const child = await startApiProcess(testDb().url, env);
  children.push(child);
  // Its first request is slower; no test may spend that time inside a held transaction, which
  // Prisma rolls back after 5 s.
  const warm = await request(child.url)
    .post(`/operations/${uuidv7()}/reconcile`)
    .set('Cookie', cookie(user.token));
  expect(warm.status).toBe(200);
  return child;
}

/**
 * Ends every job still due, so that the worker of the test runs only the test's own: the sign-up
 * of the test account enqueued a verification email too.
 */
async function settleOtherJobs(): Promise<void> {
  await client.query(
    `UPDATE jobs SET status = 'SUCCEEDED', completed_at = now(), lease_owner = NULL,
                     lease_expires_at = NULL
      WHERE completed_at IS NULL`,
  );
}

/** A worker child; without `smtpPort` it has no email settings and no SEND_EMAIL handler. */
async function workerChild(smtpPort?: number): Promise<WorkerProcess> {
  const child = await startWorkerProcess(
    testDb().url,
    smtpPort === undefined
      ? { SMTP_URL: undefined, MAIL_FROM: undefined }
      : { SMTP_URL: `smtp://127.0.0.1:${String(smtpPort)}`, MAIL_FROM },
  );
  children.push(child);
  return child;
}

/** Resolves once `check` is true; throws `what` after 10 s. Only paces the reads. */
async function until(what: string, check: () => Promise<boolean> | boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`Never happened: ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * A transaction of this test, on a connection of its own, left open after `work`: the controlled
 * dependency that keeps a child's statement waiting until `abandon()` rolls it back.
 */
async function holdTransaction(work: (holder: Client) => Promise<unknown>) {
  const holder = new Client({ connectionString: testDb().url, application_name: 'holder' });
  await holder.connect();
  await holder.query('BEGIN');
  await work(holder);
  const { rows } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
  let ended = false;
  const abandon = async (): Promise<void> => {
    if (ended) return;
    ended = true;
    await holder.query('ROLLBACK');
    await holder.end();
  };
  cleanups.push(abandon);
  return { pid: rows[0]?.pid ?? -1, abandon };
}

/**
 * Holds the next change of `cardId` with an uncommitted row of the same sequence. A command's
 * insert of its change then waits on the unique (card_id, sequence) after its receipt and its
 * card update, so the held transaction has written before it waits.
 */
const holdNextChange = (cardId: string) =>
  holdTransaction((holder) => insertCardChange(holder, { cardId, actorUserId: user.userId }));

/** The child's backend waiting on `holderPid` in a statement matching `statement`, from PostgreSQL. */
async function childWaitingOn(
  holderPid: number,
  applicationName: string,
  statement: RegExp,
): Promise<number> {
  const waiterPid = await lockWaiterPid();
  const wait = await waitUntilBlocked(testDb().prisma, waiterPid);
  expect(wait.blockingPids).toEqual([holderPid]);
  const { rows } = await client.query<{ application_name: string; query: string }>(
    'SELECT application_name, query FROM pg_stat_activity WHERE pid = $1',
    [waiterPid],
  );
  expect(rows[0]).toEqual({
    application_name: applicationName,
    query: expect.stringMatching(statement) as string,
  });
  return waiterPid;
}

const CHANGE_INSERT = /INSERT INTO "?card_changes"?/;
const JOB_RECORD = /UPDATE "?jobs"?/;
const JOB_INSERT = /INSERT INTO "?jobs"?/;

/** The backend of `applicationName` other than `except` that waits on a lock, once there is one. */
async function otherWaiter(applicationName: string, except: number): Promise<number> {
  let found = -1;
  await until(`a second backend of ${applicationName} waits on a lock`, async () => {
    const { rows } = await client.query<{ pid: number }>(
      `SELECT pid FROM pg_stat_activity
        WHERE application_name = $1 AND datname = current_database()
          AND wait_event_type = 'Lock' AND pid <> $2`,
      [applicationName, except],
    );
    found = rows[0]?.pid ?? -1;
    return rows.length === 1;
  });
  return found;
}

/** Resolves once no backend of `applicationName` is left on this database. */
const noBackendsOf = (applicationName: string) =>
  until(`every backend of ${applicationName} ended`, async () => {
    const { rows } = await client.query<{ count: string }>(
      `SELECT count(*) FROM pg_stat_activity
        WHERE application_name = $1 AND datname = current_database()`,
      [applicationName],
    );
    return Number(rows[0]?.count) === 0;
  });

/** A card at version 0 that `user` may start: owner of an active workspace without review. */
async function startableCard(): Promise<string> {
  const workspaceId = await insertWorkspace(client, {
    createdByUserId: user.userId,
    status: 'ACTIVE',
    activatedAt: new Date(),
    reviewRequired: false,
  });
  await insertWorkspaceMembership(client, { workspaceId, userId: user.userId, role: 'OWNER' });
  const boardId = await insertBoard(client, { workspaceId, createdByUserId: user.userId });
  const created = await api()
    .post(`/boards/${boardId}/cards`)
    .set('Cookie', cookie(user.token))
    .send({ operationId: uuidv7(), title: 'Card', assigneeUserId: user.userId });
  expect(created.status).toBe(200);
  return resultEnvelope.parse(created.body).data.cardId;
}

async function boardOf(cardId: string): Promise<string> {
  const { rows } = await client.query<{ board_id: string }>(
    'SELECT board_id FROM cards WHERE id = $1',
    [cardId],
  );
  return rows[0]?.board_id ?? '';
}

/** `card.start` of `cardId` at version 0, as one client request: a retry sends it again. */
async function startCommand(cardId: string) {
  const body = {
    operationId: uuidv7(),
    expectedVersion: 0,
    contextRef: await cardContextRef(client, user.userId, cardId, { version: 0 }),
  };
  return {
    operationId: body.operationId,
    send: (url: string): Promise<Response> =>
      request(url).post(`/cards/${cardId}/start`).set('Cookie', cookie(user.token)).send(body),
  };
}

function expectStarted(response: Response, cardId: string): void {
  expect(response.status).toBe(200);
  expect(resultEnvelope.parse(response.body).data).toEqual({ cardId, version: 1 });
}

/** The committed state of the card: its version, its changes and the receipts of `operationId`. */
async function committed(cardId: string, operationId: string) {
  const version = await client.query<{ version: string }>(
    'SELECT version::text FROM cards WHERE id = $1',
    [cardId],
  );
  const changes = await client.query<{ type: string }>(
    'SELECT change_type AS type FROM card_changes WHERE card_id = $1 ORDER BY sequence',
    [cardId],
  );
  const receipts = await client.query<{ status: string }>(
    'SELECT status FROM operation_receipts WHERE id = $1',
    [operationId],
  );
  return {
    version: Number(version.rows[0]?.version),
    changes: changes.rows.map((row) => row.type),
    receipts: receipts.rows.map((row) => row.status),
  };
}

/**
 * A raw HTTP/1.1 connection to `url` that stays open between requests, as the connection a
 * reverse proxy holds to the API. `mark()` starts a new reading of what the server sends.
 */
function rawConnection(url: string, { allowHalfOpen = false, slowRead = false } = {}) {
  const { hostname, port } = new URL(url);
  const socket = connect({ port: Number(port), host: hostname, allowHalfOpen });
  const received: string[] = [];
  let from = 0;
  socket.on('data', (chunk: Buffer) => {
    received.push(chunk.toString('latin1'));
    // A client that reads slowly leaves the answer's tail and the queued body unread in the
    // kernel when the server closes, which is how a reset can cut the answer short.
    if (slowRead) {
      socket.pause();
      setTimeout(() => socket.resume(), 5);
    }
  });
  socket.on('error', () => undefined);
  // Not `once(socket, 'close')`: that rejects on the 'error' event, and a server that destroys a
  // connection with no answer running, while it holds a body it never read, ends it with a reset,
  // which is expected here.
  const closed = new Promise<void>((resolve) =>
    socket.once('close', () => {
      resolve();
    }),
  );
  cleanups.push(async () => {
    socket.destroy();
    await closed;
  });
  const text = (): string => received.join('').slice(from);
  return {
    closed,
    send: (raw: string): void => {
      if (!socket.destroyed) socket.write(raw);
    },
    /** What the server sent since the last `mark()`. */
    text,
    mark: (): void => {
      from = received.join('').length;
    },
    /** True once one whole answer (headers and a body of its Content-Length) has arrived. */
    answered: (): boolean => {
      const end = answerEnd(text());
      return end !== undefined && text().length >= end;
    },
    /** The body of the first answer, as bytes. */
    body: (): Buffer => {
      const answer = text();
      const end = answerEnd(answer) ?? answer.length;
      return Buffer.from(answer.slice(answer.indexOf('\r\n\r\n') + 4, end), 'latin1');
    },
    /** What the server sent after the first whole answer: a second answer would be here. */
    afterAnswer: (): string => text().slice(answerEnd(text()) ?? text().length),
  };
}

/** Where the first answer in `received` ends, once its headers have arrived. */
function answerEnd(received: string): number | undefined {
  const headersEnd = received.indexOf('\r\n\r\n');
  if (headersEnd < 0) return undefined;
  const length = /^content-length: *(\d+)$/im.exec(received.slice(0, headersEnd))?.[1];
  return length === undefined ? undefined : headersEnd + 4 + Number(length);
}

/** A request of `user` as raw HTTP/1.1 bytes, asking to keep the connection open. */
function rawRequest(method: 'GET' | 'POST', path: string, body?: unknown): string {
  const payload = body === undefined ? '' : JSON.stringify(body);
  return [
    `${method} ${path} HTTP/1.1`,
    'Host: 127.0.0.1',
    'Connection: keep-alive',
    `Cookie: ${cookie(user.token)}`,
    ...(body === undefined
      ? []
      : [
          'Content-Type: application/json',
          `Content-Length: ${String(Buffer.byteLength(payload))}`,
        ]),
    '',
    payload,
  ].join('\r\n');
}

/** A card creation on `boardId` with a new operation ID, sent after shutdown began. */
function lateCard(boardId: string, fillerBytes = 0): { operationId: string; raw: string } {
  const operationId = uuidv7();
  return {
    operationId,
    raw: rawRequest('POST', `/boards/${boardId}/cards`, {
      operationId,
      title: 'Late card',
      assigneeUserId: user.userId,
      ...(fillerBytes > 0 ? { filler: 'x'.repeat(fillerBytes) } : {}),
    }),
  };
}

/** True when `promise` settles within `ms`. */
const settlesWithin = (promise: Promise<unknown>, ms: number): Promise<boolean> =>
  Promise.race([
    promise.then(() => true),
    new Promise<boolean>((resolve) => {
      setTimeout(() => {
        resolve(false);
      }, ms).unref();
    }),
  ]);

async function receiptsFor(operationId: string): Promise<unknown[]> {
  const { rows } = await client.query<{ one: number }>(
    'SELECT 1 AS one FROM operation_receipts WHERE id = $1',
    [operationId],
  );
  return rows;
}

/** An active file of `cardId` with `size` random bytes, stored in the Compose MinIO. */
async function storedFile(cardId: string, size: number) {
  const bytes = randomBytes(size);
  const attachmentId = uuidv7();
  const objectKey = `attachments/cards/${cardId}/${attachmentId}`;
  const { s3 } = ENVIRONMENT;
  const storage = new S3Client({
    region: s3.region,
    endpoint: s3.endpoint,
    forcePathStyle: s3.forcePathStyle,
    credentials: s3.credentials === undefined ? undefined : { ...s3.credentials },
  });
  try {
    await storage.send(new PutObjectCommand({ Bucket: s3.bucket, Key: objectKey, Body: bytes }));
  } finally {
    storage.destroy();
  }
  await insertAttachment(client, { id: attachmentId, cardId, sizeBytes: size, objectKey });
  return { attachmentId, bytes };
}

const HOLD_AFTER_BYTES = 64 * 1024;

/**
 * A TCP proxy to the Compose MinIO for the API child. After `hold()`, the first answer to pass
 * 64 KiB stops there until `release()`: a download whose storage read is still running.
 */
async function startStorageProxy() {
  const { endpoint } = ENVIRONMENT.s3;
  if (endpoint === undefined) throw new Error('The storage proxy needs S3_ENDPOINT.');
  const target = new URL(endpoint);
  const holding = Promise.withResolvers<undefined>();
  const released = Promise.withResolvers<undefined>();
  let armed = false;
  let passed = 0;
  const sockets: Socket[] = [];
  const server = createServer((downstream) => {
    const upstream = connect(Number(target.port), target.hostname);
    sockets.push(downstream, upstream);
    let pending = Promise.resolve();
    downstream.pipe(upstream);
    upstream.on('data', (chunk: Buffer) => {
      if (armed) {
        passed += chunk.length;
        if (passed > HOLD_AFTER_BYTES) {
          armed = false;
          upstream.pause();
          holding.resolve(undefined);
          pending = released.promise.then(() => {
            downstream.write(chunk);
            upstream.resume();
          });
          return;
        }
      }
      downstream.write(chunk);
    });
    upstream.on('end', () => void pending.then(() => downstream.end()));
    upstream.on('error', () => downstream.destroy());
    downstream.on('error', () => upstream.destroy());
    downstream.on('close', () => upstream.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(async () => {
    released.resolve(undefined);
    for (const socket of sockets) socket.destroy();
    server.close();
    await once(server, 'close');
  });
  return {
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    holding: holding.promise,
    hold: (): void => {
      armed = true;
    },
    release: (): void => {
      released.resolve(undefined);
    },
  };
}

/** True once a new connection to `url` is refused: the listener no longer admits requests. */
const refuses = (url: string): Promise<boolean> =>
  fetch(`${url}/health/live`).then(
    () => false,
    (error: unknown) => (error as { cause?: { code?: string } }).cause?.code === 'ECONNREFUSED',
  );

interface SmtpServer {
  readonly port: number;
  /** The raw message of every DATA phase that reached its end, in order. */
  readonly messages: string[];
  /** Resolves when the next message has been received, before the server answers it. */
  nextMessage(): Promise<void>;
  /** Answers the message the server holds; later messages are answered at once. */
  release(): void;
}

/**
 * Speaks just enough SMTP for one message per connection and holds the reply to the end of the
 * first message until release(): the provider has the whole message but has not accepted it.
 */
async function startSmtp(): Promise<SmtpServer> {
  const sockets: Socket[] = [];
  const messages: string[] = [];
  const held = Promise.withResolvers<undefined>();
  let received = Promise.withResolvers<undefined>();
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => undefined);
    let pending = '';
    let data: string[] | undefined;
    const say = (reply: string): void => {
      socket.write(`${reply}\r\n`);
    };
    const answer = (line: string): void => {
      if (data !== undefined) {
        if (line !== '.') {
          data.push(line);
          return;
        }
        messages.push(data.join('\r\n'));
        data = undefined;
        received.resolve(undefined);
        received = Promise.withResolvers<undefined>();
        void held.promise.then(() => {
          say('250 2.0.0 fake-queued');
        });
        return;
      }
      const command = line.toUpperCase();
      if (command.startsWith('EHLO')) say('250 fake.invalid');
      else if (command.startsWith('DATA')) {
        data = [];
        say('354 go ahead');
      } else if (command.startsWith('QUIT')) socket.end('221 2.0.0 bye\r\n');
      else say('250 2.0.0 ok');
    };
    socket.on('data', (chunk: Buffer) => {
      pending += chunk.toString('latin1');
      const lines = pending.split('\r\n');
      pending = lines.pop() ?? '';
      lines.forEach(answer);
    });
    say('220 fake.invalid ESMTP');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    held.resolve(undefined);
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  return {
    port: (server.address() as AddressInfo).port,
    messages,
    nextMessage: () => received.promise,
    release: () => {
      held.resolve(undefined);
    },
  };
}

/** A SEND_EMAIL job for a new user's verification token, due at once. */
async function emailJob(): Promise<{ userId: string; jobId: string }> {
  const userId = uuidv7();
  await client.query(
    `INSERT INTO users (id, email, name, updated_at) VALUES ($1, $2, 'Fake Name', now())`,
    [userId, `user-${userId}@example.test`],
  );
  const jobId = await runInTransaction(
    testDb().prisma,
    async ({ tx }) => {
      const config = { env: { emailedTokenKeys: EMAILED_TOKEN_KEYS }, values: CONFIGURED_VALUES };
      const issued = await issueAuthToken(tx, config, userId, 'EMAIL_VERIFICATION');
      return (await enqueueJob(tx, authEmailJob(issued.id))).id;
    },
    { label: 'test.shutdown' },
  );
  return { userId, jobId };
}

async function jobRow(id: string) {
  const { rows } = await client.query<{ status: string; attempts: number }>(
    'SELECT status::text AS status, attempts FROM jobs WHERE id = $1',
    [id],
  );
  return rows[0];
}

async function tokensOf(userId: string) {
  const { rows } = await client.query<Record<string, unknown>>(
    'SELECT * FROM auth_tokens WHERE user_id = $1 ORDER BY id',
    [userId],
  );
  return rows;
}

/** The headers and the body of a raw message. */
function partsOf(message: string): { messageId: string | undefined; body: string } {
  const split = message.indexOf('\r\n\r\n');
  // A long header is folded onto the next line (RFC 5322 §2.2.3).
  const headers = message.slice(0, split).replace(/\r\n[ \t]+/g, ' ');
  return {
    messageId: /^Message-ID: *(.+)$/im.exec(headers)?.[1],
    body: message.slice(split + 4),
  };
}

describe('SIGTERM (V-15 graceful shutdown)', () => {
  it(
    'lets the API finish a command held in its transaction, admits no new request and exits 0',
    async () => {
      const child = await apiChild();
      const cardId = await startableCard();
      const command = await startCommand(cardId);
      const holder = await holdNextChange(cardId);
      const answer = command.send(child.url).then((response) => response);
      const waiterPid = await childWaitingOn(
        holder.pid,
        API_PROCESS_APPLICATION_NAME,
        CHANGE_INSERT,
      );

      const stopping = child.stop();
      await until('the API refuses new connections', () => refuses(child.url));
      // Still held: the refusal came while the command was in its transaction.
      expect(await backendActivity(testDb().prisma, waiterPid)).toMatchObject({
        waitEventType: 'Lock',
        blockingPids: [holder.pid],
      });
      await holder.abandon();

      expectStarted(await answer, cardId);
      expect(await stopping).toBe(0);
      expect(await committed(cardId, command.operationId)).toEqual({
        version: 1,
        changes: ['CREATED', 'STARTED'],
        receipts: ['APPLIED'],
      });
    },
    SHUTDOWN_TEST_TIMEOUT_MS,
  );

  it(
    'admits no new command on a keep-alive connection opened before SIGTERM',
    async () => {
      const child = await apiChild();
      const cardId = await startableCard();
      const boardId = await boardOf(cardId);
      const connection = rawConnection(child.url);
      connection.send(rawRequest('GET', '/health/live'));
      await until('the keep-alive probe is answered', connection.answered);
      expect(connection.text()).toMatch(/^HTTP\/1\.1 200/);
      connection.mark();
      const command = await startCommand(cardId);
      const holder = await holdNextChange(cardId);
      const answer = command.send(child.url).then((response) => response);
      await childWaitingOn(holder.pid, API_PROCESS_APPLICATION_NAME, CHANGE_INSERT);

      const stopping = child.stop();
      await until('the API refuses new connections', () => refuses(child.url));
      const late = lateCard(boardId);
      connection.send(late.raw);
      // Released before anything else is awaited: a late command that was admitted then
      // commits and fails the assertions below instead of waiting for the test's time limit.
      await holder.abandon();

      expectStarted(await answer, cardId);
      expect(await stopping).toBe(0);
      await connection.closed;
      expect(connection.text()).not.toMatch(/HTTP\/1\.1 2/);
      expect(await receiptsFor(late.operationId)).toEqual([]);
    },
    SHUTDOWN_TEST_TIMEOUT_MS,
  );

  it.each<NodeJS.Signals>(['SIGTERM', 'SIGINT', 'SIGHUP'])(
    'on %s, answers the command in flight with Connection: close and admits none queued behind it',
    async (signal) => {
      const child = await apiChild();
      const cardId = await startableCard();
      const boardId = await boardOf(cardId);
      const command = await startCommand(cardId);
      const holder = await holdNextChange(cardId);
      const connection = rawConnection(child.url);
      connection.send(
        rawRequest('POST', `/cards/${cardId}/start`, {
          operationId: command.operationId,
          expectedVersion: 0,
          contextRef: await cardContextRef(client, user.userId, cardId, { version: 0 }),
        }),
      );
      await childWaitingOn(holder.pid, API_PROCESS_APPLICATION_NAME, CHANGE_INSERT);

      const stopping = child.stop(signal);
      await until('the API refuses new connections', () => refuses(child.url));
      // The next command on the same connection, pipelined behind the one in flight, as a proxy
      // reusing its upstream connection does.
      const late = lateCard(boardId);
      connection.send(late.raw);
      await until('the API drops the queued command', () =>
        child.output().includes('"event":"http.request_dropped"'),
      );
      await holder.abandon();

      expect(await stopping).toBe(0);
      await connection.closed;
      expect(connection.text()).toMatch(/^HTTP\/1\.1 200/);
      expect(connection.text()).toMatch(/^Connection: close$/im);
      expect(connection.afterAnswer()).toBe('');
      expect(await receiptsFor(late.operationId)).toEqual([]);
      // Dropped before any handler: not even the request logger saw it.
      expect(child.output()).not.toContain('"route":"/boards/:boardId/cards"');
      expect(await committed(cardId, command.operationId)).toEqual({
        version: 1,
        changes: ['CREATED', 'STARTED'],
        receipts: ['APPLIED'],
      });
      expect(child.output()).toMatch(/"event":"http\.shutdown_started"[^\n]*"running":1/);
    },
    SHUTDOWN_TEST_TIMEOUT_MS,
  );

  it(
    'lets a download streaming at SIGTERM finish, admits no command queued behind it and then closes',
    async () => {
      const storage = await startStorageProxy();
      const child = await apiChild({ S3_ENDPOINT: storage.url });
      const cardId = await startableCard();
      const boardId = await boardOf(cardId);
      const file = await storedFile(cardId, 4_000_000);
      // A client that keeps its side open after the server's FIN, as some proxies do.
      const connection = rawConnection(child.url, { allowHalfOpen: true, slowRead: true });
      storage.hold();
      connection.send(rawRequest('GET', `/attachments/${file.attachmentId}/content`));
      await storage.holding;
      await until('the download headers arrive', () => connection.text().includes('\r\n\r\n'));

      const stopping = child.stop();
      await until('the API refuses new connections', () => refuses(child.url));
      // A body that arrives behind the running answer: the server reads and discards it, and it
      // must neither cut the answer nor hold the connection open.
      const late = lateCard(boardId, 1_000_000);
      connection.send(late.raw);
      storage.release();
      await until('the download is complete', connection.answered);

      // Its headers left before the signal, announcing keep-alive: the server must still end the
      // connection at once, not after the keep-alive timeout or never.
      expect(await settlesWithin(stopping, KEEP_ALIVE_TIMEOUT_MS)).toBe(true);
      expect(await stopping).toBe(0);
      expect(connection.text()).toMatch(/^HTTP\/1\.1 200/);
      expect(connection.body().equals(file.bytes)).toBe(true);
      expect(connection.afterAnswer()).toBe('');
      expect(await receiptsFor(late.operationId)).toEqual([]);
      // Dropped before any handler: not even the request logger saw it.
      expect(child.output()).not.toContain('"route":"/boards/:boardId/cards"');
    },
    SHUTDOWN_TEST_TIMEOUT_MS,
  );

  it(
    'lets the worker finish a running job, claims no new one and exits 0',
    async () => {
      const smtp = await startSmtp();
      await settleOtherJobs();
      const first = await emailJob();
      const sent = smtp.nextMessage();
      const worker = await workerChild(smtp.port);
      await sent; // the handler is in flight: the provider holds its reply

      const stopping = worker.stop();
      await until('the runner stopped claiming', () =>
        worker.output().includes('"event":"job.shutdown_started"'),
      );
      const second = await emailJob();
      smtp.release();

      expect(await stopping).toBe(0);
      expect(await jobRow(first.jobId)).toEqual({ status: 'SUCCEEDED', attempts: 1 });
      expect(await jobRow(second.jobId)).toEqual({ status: 'PENDING', attempts: 0 });
      expect(smtp.messages).toHaveLength(1);
      expect(worker.output()).not.toContain('job.drain_timeout');
    },
    SHUTDOWN_TEST_TIMEOUT_MS,
  );
});

describe('SIGKILL (V-15 forced kill)', () => {
  it(
    'commits nothing of an API transaction it kills, and a retry of the operation gets one outcome',
    async () => {
      const killed = await apiChild();
      const cardId = await startableCard();
      const command = await startCommand(cardId);
      const holder = await holdNextChange(cardId);
      const lost = command.send(killed.url).then(
        () => 'answered',
        () => 'lost',
      );
      await childWaitingOn(holder.pid, API_PROCESS_APPLICATION_NAME, CHANGE_INSERT);

      await killed.kill();
      expect(await lost).toBe('lost');
      // The orphaned backend's insert goes on, finds its client gone and rolls back.
      await holder.abandon();
      await noBackendsOf(API_PROCESS_APPLICATION_NAME);
      expect(await committed(cardId, command.operationId)).toEqual({
        version: 0,
        changes: ['CREATED'],
        receipts: [],
      });

      const next = await apiChild();
      expectStarted(await command.send(next.url), cardId);
      expectStarted(await command.send(next.url), cardId);
      expect(await committed(cardId, command.operationId)).toEqual({
        version: 1,
        changes: ['CREATED', 'STARTED'],
        receipts: ['APPLIED'],
      });
      expect(await next.stop()).toBe(0);
    },
    SHUTDOWN_TEST_TIMEOUT_MS,
  );

  it(
    'reclaims a job killed after the provider accepted its email and sends the same message once more',
    async () => {
      const smtp = await startSmtp();
      await settleOtherJobs();
      const mail = await emailJob();
      const issued = await tokensOf(mail.userId);
      const sent = smtp.nextMessage();
      const killed = await workerChild(smtp.port);
      await sent;
      // The job is claimed; holding its row keeps the result from being recorded once the
      // provider accepts the message.
      const holder = await holdTransaction((holder) =>
        holder.query('SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE', [mail.jobId]),
      );
      smtp.release();
      const recordPid = await childWaitingOn(
        holder.pid,
        WORKER_PROCESS_APPLICATION_NAME,
        JOB_RECORD,
      );

      await killed.kill();
      // A statement that already reached PostgreSQL finishes without its client, so the record
      // would still commit. The window under test is a death after the provider accepted and before
      // the record: that backend is ended too, as a crash of the host ends both.
      await client.query('SELECT pg_terminate_backend($1)', [recordPid]);
      await noBackendsOf(WORKER_PROCESS_APPLICATION_NAME);
      await holder.abandon();
      expect(await jobRow(mail.jobId)).toEqual({ status: 'RUNNING', attempts: 1 });
      await client.query(
        `UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
        [mail.jobId],
      );

      const next = await workerChild(smtp.port);
      await until('the job is recorded', async () => {
        return (await jobRow(mail.jobId))?.status === 'SUCCEEDED';
      });
      expect(await next.stop()).toBe(0);

      expect(await jobRow(mail.jobId)).toEqual({ status: 'SUCCEEDED', attempts: 2 });
      expect(smtp.messages).toHaveLength(2);
      const [original, repeated] = smtp.messages.map(partsOf);
      expect(original?.messageId).toEqual(expect.stringMatching(/^<send-email\./));
      expect(repeated?.messageId).toBe(original?.messageId);
      expect(repeated?.body).toBe(original?.body);
      // No fresh token and no moved expiry: the repeat is the same email, not a new one.
      expect(await tokensOf(mail.userId)).toEqual(issued);
    },
    SHUTDOWN_TEST_TIMEOUT_MS,
  );

  it(
    'gives one outcome to a retry sent while the killed transaction still holds its locks',
    async () => {
      const killed = await apiChild();
      const other = await apiChild();
      const cardId = await startableCard();
      const command = await startCommand(cardId);
      const holder = await holdNextChange(cardId);
      void command.send(killed.url).catch(() => undefined);
      const orphanPid = await childWaitingOn(
        holder.pid,
        API_PROCESS_APPLICATION_NAME,
        CHANGE_INSERT,
      );

      await killed.kill();
      // The client sends the same request again at once, to another process, while the killed
      // process's transaction is still open in PostgreSQL.
      const retry = command.send(other.url).then((response) => response);
      const retryPid = await otherWaiter(API_PROCESS_APPLICATION_NAME, orphanPid);
      expect((await waitUntilBlocked(testDb().prisma, retryPid)).blockingPids).toEqual([orphanPid]);
      await holder.abandon();

      expectStarted(await retry, cardId);
      expectStarted(await command.send(other.url), cardId);
      expect(await committed(cardId, command.operationId)).toEqual({
        version: 1,
        changes: ['CREATED', 'STARTED'],
        receipts: ['APPLIED'],
      });
      expect(await other.stop()).toBe(0);
    },
    SHUTDOWN_TEST_TIMEOUT_MS,
  );

  it(
    'commits nothing of a job transaction it kills, and the job finishes once after its lease',
    async () => {
      await settleOtherJobs();
      // Creating a card records a change and enqueues the job that verifies its anchor: one
      // transaction that marks the anchor verified and enqueues the finalizer.
      const cardId = await startableCard();
      const { rows: jobs } = await client.query<{ id: string; change_id: string }>(
        `SELECT id, payload->>'changeId' AS change_id FROM jobs
          WHERE type = 'VERIFY_CHANGE_ANCHOR' AND payload->>'cardId' = $1`,
        [cardId],
      );
      expect(jobs).toHaveLength(1);
      const { id: jobId, change_id: changeId } = jobs[0] ?? { id: '', change_id: '' };
      const anchor = async () => {
        const verified = await client.query<{ verified: boolean }>(
          'SELECT anchor_verified AS verified FROM card_changes WHERE id = $1',
          [changeId],
        );
        const finalizers = await client.query(
          `SELECT 1 FROM jobs WHERE type = 'FINALIZE_CHANGE_WINDOW' AND payload->>'changeId' = $1`,
          [changeId],
        );
        return { verified: verified.rows[0]?.verified, finalizers: finalizers.rows.length };
      };
      // The handler's last write is the finalizer job, keyed by the change's deadline, which
      // the provisional deadline already holds when it is the later one. An uncommitted row with
      // that key makes the handler wait after it has marked the anchor verified.
      const holder = await holdTransaction((holder) =>
        holder.query(
          `INSERT INTO jobs (id, type, payload, status, idempotency_key, run_after, max_attempts)
           SELECT $1, 'FINALIZE_CHANGE_WINDOW', '{}'::jsonb, 'PENDING',
                  'FINALIZE_CHANGE_WINDOW:' || id || ':'
                    || floor(extract(epoch FROM dispute_closes_at) * 1000)::bigint,
                  now(), 1
             FROM card_changes WHERE id = $2`,
          [uuidv7(), changeId],
        ),
      );
      const killed = await workerChild();
      await childWaitingOn(holder.pid, WORKER_PROCESS_APPLICATION_NAME, JOB_INSERT);

      await killed.kill();
      // The orphaned backend's insert goes on, finds its client gone and rolls back.
      await holder.abandon();
      await noBackendsOf(WORKER_PROCESS_APPLICATION_NAME);
      expect(await anchor()).toEqual({ verified: false, finalizers: 0 });
      expect(await jobRow(jobId)).toEqual({ status: 'RUNNING', attempts: 1 });
      await client.query(
        `UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
        [jobId],
      );

      const next = await workerChild();
      await until('the job is recorded', async () => {
        return (await jobRow(jobId))?.status === 'SUCCEEDED';
      });
      expect(await next.stop()).toBe(0);
      expect(await jobRow(jobId)).toEqual({ status: 'SUCCEEDED', attempts: 2 });
      expect(await anchor()).toEqual({ verified: true, finalizers: 1 });
    },
    SHUTDOWN_TEST_TIMEOUT_MS,
  );
});
