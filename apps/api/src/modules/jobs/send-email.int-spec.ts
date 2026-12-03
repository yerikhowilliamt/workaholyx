// SEND_EMAIL for auth tokens (System Design 4.7, D-21; V-09, email clauses), on real PostgreSQL
// and real SMTP against Mailpit. Provider faults are injected with real sockets: a port nothing
// listens on, a server that accepts and never answers, and a server that answers with scripted
// SMTP replies. No transport is mocked and no test sleeps: a lease expires by an UPDATE in
// database time, and a timeout is a value the test sets.
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { PrismaPg } from '@prisma/adapter-pg';
import { Client } from 'pg';
import { connectTestDatabase, type TestDatabase } from '../../../test/integration/database';
import { insertWorkspace } from '../../../test/support/fixtures';
import { mailpitSmtpUrl, messagesTo, oldestFirst } from '../../../test/support/mailpit';
import { parseEnvironment } from '../../common/config/config.module';
import { CONFIGURED_VALUES } from '../../common/config/configured-values';
import { runInTransaction } from '../../common/database/transaction';
import { uuidv7 } from '../../common/ids/uuidv7';
import { ApiLogger, createJsonLogger, WORKER_SERVICE } from '../../common/logging/logger.module';
import {
  deriveEmailedToken,
  tokenVerifier,
  type TokenKeyRing,
} from '../../common/tokens/emailed-tokens';
import { PrismaClient } from '../../generated/prisma/client';
import { issueAuthToken, type EmailedAuthTokenPurpose } from '../identity/auth-tokens';
import { authEmailJob, enqueueJob, invitationEmailJob, SEND_EMAIL_MAX_ATTEMPTS } from './job-queue';
import { JOB_ERROR_CODE, JOB_RUNNER_DEFAULTS, JobRunner, type JobHandler } from './job-runner';
import {
  createSendEmailHandler,
  SEND_EMAIL_CODE,
  SMTP_TIMEOUTS,
  smtpOptions,
  type SmtpTimeouts,
} from './send-email.handler';

const environment = parseEnvironment(process.env);
/** Mailpit's SMTP port: the guard refuses any other server before a test sends. */
const MAILPIT = mailpitSmtpUrl(environment.email?.smtpUrl);
/** The sender address of every test. */
const MAIL_FROM = environment.email?.from ?? '';
const ORIGIN = environment.publicOrigin;
const MESSAGE_ID_DOMAIN = MAIL_FROM.slice(MAIL_FROM.lastIndexOf('@') + 1);

/** Obviously fake derivation keys, one per version. */
function ring(...versions: number[]): TokenKeyRing {
  const keys = versions.map(
    (version) =>
      `${String(version)}:${Buffer.alloc(32, `fake-key-${String(version)}`).toString('base64url')}`,
  );
  return parseEnvironment({ ...process.env, EMAILED_TOKEN_KEYS: keys.join(',') }).emailedTokenKeys;
}

let db: TestDatabase;
let prisma: PrismaClient;
/** Every log capture of the current test, checked for leaks after it. */
let captures: Capture[] = [];
/** Tokens, links, addresses and passwords of the current test: none may reach a log or a job. */
let leakTerms: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

beforeAll(async () => {
  db = await connectTestDatabase();
  prisma = db.prisma;
});

afterAll(async () => {
  await db.disconnect();
});

beforeEach(async () => {
  await db.reset();
  captures = [];
  leakTerms = [];
});

afterEach(async () => {
  jest.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  const logged = captures.map((capture) => capture.text()).join('');
  expect(leakTerms.filter((term) => logged.includes(term))).toEqual([]);
  // The whole job row, last_error included.
  const stored = await prisma.$queryRaw<{ row: string }[]>`SELECT j::text AS row FROM jobs j`;
  expect(leakTerms.filter((term) => stored.some(({ row }) => row.includes(term)))).toEqual([]);
});

type LogLine = Record<string, unknown>;

interface Capture {
  readonly logger: ApiLogger;
  text(): string;
  events(event: string): LogLine[];
}

function capture(): Capture {
  const raw: string[] = [];
  const logger = new ApiLogger(
    createJsonLogger({ write: (line: string) => raw.push(line) }, WORKER_SERVICE),
  );
  const created: Capture = {
    logger,
    text: () => raw.join(''),
    events: (event) =>
      raw.map((line) => JSON.parse(line) as LogLine).filter((line) => line.event === event),
  };
  captures.push(created);
  return created;
}

/** A real runner on the test database with one SEND_EMAIL handler; a test calls runOnce(). */
function runnerFor(handler: JobHandler, log: Capture): JobRunner {
  return new JobRunner(
    prisma,
    { current: () => 'ready' },
    { SEND_EMAIL: handler },
    { ...JOB_RUNNER_DEFAULTS, logger: log.logger },
  );
}

interface WorkerOptions {
  readonly timeouts?: SmtpTimeouts;
  readonly keys?: TokenKeyRing;
  /** The handler's database client; the runner keeps the test's. */
  readonly client?: PrismaClient;
}

/** The real handler, sending to `smtpUrl`, in a real runner: what the worker module builds. */
function worker(
  smtpUrl: string,
  options: WorkerOptions = {},
): { runner: JobRunner; log: Capture; handler: JobHandler } {
  const log = capture();
  const handler = createSendEmailHandler({
    prisma: options.client ?? prisma,
    config: {
      env: {
        publicOrigin: ORIGIN,
        emailedTokenKeys: options.keys ?? environment.emailedTokenKeys,
        email: { smtpUrl, from: MAIL_FROM },
      },
      values: CONFIGURED_VALUES,
    },
    logger: log.logger,
    timeouts: options.timeouts,
  });
  return { runner: runnerFor(handler, log), log, handler };
}

function inTransaction<T>(work: (tx: Parameters<typeof enqueueJob>[0]) => Promise<T>): Promise<T> {
  return runInTransaction(prisma, ({ tx }) => work(tx), { label: 'test.send-email' });
}

/** A user with an address no other test and no other Jest worker uses. */
async function addUser(): Promise<{ userId: string; address: string }> {
  const userId = uuidv7();
  const address = `user-${userId}@example.test`;
  await prisma.$executeRaw`
    INSERT INTO users (id, email, name, updated_at)
    VALUES (${userId}::uuid, ${address}, 'Fake Name Never Sent', now())`;
  leakTerms.push(address);
  return { userId, address };
}

const PATHS: Record<EmailedAuthTokenPurpose, string> = {
  EMAIL_VERIFICATION: '/verify-email',
  PASSWORD_RESET: '/reset-password',
};

interface EmailJob {
  readonly userId: string;
  readonly address: string;
  readonly tokenId: string;
  readonly jobId: string;
  /** What the email must carry, derived here from the row ID. */
  readonly token: string;
  readonly link: string;
}

/** A user, a token and its job, committed in one transaction, as a route does it. */
async function addEmailJob(
  purpose: EmailedAuthTokenPurpose = 'EMAIL_VERIFICATION',
  keys: TokenKeyRing = environment.emailedTokenKeys,
): Promise<EmailJob> {
  const { userId, address } = await addUser();
  const { tokenId, jobId } = await inTransaction(async (tx) => {
    const issued = await issueAuthToken(
      tx,
      { env: { emailedTokenKeys: keys }, values: CONFIGURED_VALUES },
      userId,
      purpose,
    );
    const enqueued = await enqueueJob(tx, authEmailJob(issued.id));
    return { tokenId: issued.id, jobId: enqueued.id };
  });
  const token = deriveEmailedToken(keys, keys.currentVersion, purpose, tokenId);
  const link = `${ORIGIN}${PATHS[purpose]}#token=${token}`;
  leakTerms.push(token, link);
  return { userId, address, tokenId, jobId, token, link };
}

/** A SEND_EMAIL job with any stored payload, written past enqueueJob's checks. */
async function addRawJob(payload: string): Promise<string> {
  const id = uuidv7();
  await prisma.$executeRaw`
    INSERT INTO jobs (id, type, payload, status, idempotency_key, run_after, max_attempts)
    VALUES (${id}::uuid, 'SEND_EMAIL', ${payload}::jsonb, 'PENDING', ${`test:${id}`}, now(),
            ${SEND_EMAIL_MAX_ATTEMPTS}::integer)`;
  return id;
}

interface JobRow {
  status: string;
  attempts: number;
  generation: number;
  lastError: string | null;
  payload: unknown;
  completed: boolean;
  /** Seconds from the database's now() to run_after. */
  runAfterSeconds: number;
}

/** The committed row, with every time compared in the database. */
async function job(id: string): Promise<JobRow> {
  const [row] = await prisma.$queryRaw<JobRow[]>`
    SELECT status::text AS status, attempts, lease_generation::integer AS generation,
           last_error AS "lastError", payload,
           completed_at IS NOT NULL AND completed_at <= now() AS completed,
           EXTRACT(EPOCH FROM run_after - now())::float8 AS "runAfterSeconds"
      FROM jobs WHERE id = ${id}::uuid`;
  if (row === undefined) throw new Error('No such job.');
  return row;
}

interface TokenRow {
  id: string;
  verifier: Uint8Array;
  expiresAt: Date;
  consumed: boolean;
}

async function tokensOf(userId: string): Promise<TokenRow[]> {
  return prisma.$queryRaw<TokenRow[]>`
    SELECT id, token_verifier AS verifier, expires_at AS "expiresAt",
           consumed_at IS NOT NULL AS consumed
      FROM auth_tokens WHERE user_id = ${userId}::uuid ORDER BY id`;
}

async function expireLease(id: string): Promise<void> {
  await prisma.$executeRaw`
    UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = ${id}::uuid`;
}

async function makeDue(id: string): Promise<void> {
  await prisma.$executeRaw`
    UPDATE jobs SET run_after = now() - interval '1 second' WHERE id = ${id}::uuid`;
}

/** The one line of a body that is the link. */
function linkOf(text: string): string {
  const links = text.split(/\r?\n/).filter((line) => line.startsWith(ORIGIN));
  expect(links).toHaveLength(1);
  return links[0] ?? '';
}

/** A retry after the first attempt: 30 s later in database time, and not completed. */
function expectFirstRetry(row: JobRow, code: string): void {
  expect(row).toMatchObject({
    status: 'FAILED_RETRYABLE',
    attempts: 1,
    lastError: code,
    completed: false,
  });
  expect(row.runAfterSeconds).toBeGreaterThan(25);
  expect(row.runAfterSeconds).toBeLessThanOrEqual(30);
}

function listen(server: ReturnType<typeof createServer>): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function closeServer(server: ReturnType<typeof createServer>, sockets: Socket[]): Promise<void> {
  for (const socket of sockets) socket.destroy();
  return new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

/** A port nothing listens on. */
async function closedPort(): Promise<number> {
  const server = createServer();
  const port = await listen(server);
  await closeServer(server, []);
  return port;
}

interface Front {
  readonly port: number;
  readonly sockets: Socket[];
  /**
   * `silent` accepts and never answers; `greeting` sends the SMTP greeting and then never
   * answers; `mailpit` passes the connection on to Mailpit.
   */
  mode: 'silent' | 'greeting' | 'mailpit';
}

/** A TCP server standing in for the provider: a test changes what is behind the same port. */
async function startFront(mode: Front['mode']): Promise<Front> {
  const sockets: Socket[] = [];
  const mailpit = new URL(MAILPIT);
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => undefined);
    if (front.mode === 'greeting') socket.write('220 fake.invalid ESMTP\r\n');
    if (front.mode !== 'mailpit') return;
    const upstream = connect(Number(mailpit.port), mailpit.hostname);
    sockets.push(upstream);
    upstream.on('error', () => socket.destroy());
    socket.pipe(upstream).pipe(socket);
  });
  const front: Front = { port: await listen(server), sockets, mode };
  cleanups.push(() => closeServer(server, sockets));
  return front;
}

interface Script {
  /** The greeting; default 220. */
  readonly greeting?: string;
  /** Advertise AUTH in the EHLO answer. */
  readonly auth?: boolean;
  /** Replies by command (`AUTH`, `MAIL FROM`, `RCPT TO`, `DATA`) and `.` for the message end. */
  readonly replies?: Readonly<Record<string, string>>;
  /** Filled with the verb of every command the server gets (never its arguments). */
  readonly received?: string[];
}

/** A server that speaks just enough SMTP to answer one message with the scripted replies. */
async function startSmtp(script: Script): Promise<number> {
  const sockets: Socket[] = [];
  const replies = script.replies ?? {};
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => undefined);
    let pending = '';
    let inMessage = false;
    const say = (reply: string): void => {
      socket.write(`${reply}\r\n`);
    };
    const answer = (line: string): void => {
      if (inMessage) {
        if (line !== '.') return;
        inMessage = false;
        say(replies['.'] ?? '250 2.0.0 fake-queued');
        return;
      }
      const command = line.toUpperCase();
      script.received?.push(command.split(' ')[0] ?? '');
      if (command.startsWith('EHLO')) {
        say(script.auth === true ? '250-fake.invalid\r\n250 AUTH PLAIN LOGIN' : '250 fake.invalid');
      } else if (command.startsWith('STARTTLS')) say('502 5.5.1 command not implemented');
      else if (command.startsWith('AUTH')) say(replies.AUTH ?? '235 2.7.0 ok');
      else if (command.startsWith('MAIL FROM')) say(replies['MAIL FROM'] ?? '250 2.1.0 ok');
      else if (command.startsWith('RCPT TO')) say(replies['RCPT TO'] ?? '250 2.1.5 ok');
      else if (command.startsWith('DATA')) {
        const reply = replies.DATA ?? '354 go ahead';
        inMessage = reply.startsWith('354');
        say(reply);
      } else if (command.startsWith('QUIT')) socket.end('221 2.0.0 bye\r\n');
      else say('250 2.0.0 ok');
    };
    socket.on('data', (chunk: Buffer) => {
      pending += chunk.toString('latin1');
      const lines = pending.split('\r\n');
      pending = lines.pop() ?? '';
      lines.forEach(answer);
    });
    say(script.greeting ?? '220 fake.invalid ESMTP');
  });
  const port = await listen(server);
  cleanups.push(() => closeServer(server, sockets));
  return port;
}

/** A Prisma client for a port nothing listens on: every query fails at once. */
async function unreachableDatabase(): Promise<PrismaClient> {
  const port = await closedPort();
  // Obviously fake credentials; nothing answers on this port.
  const client = new PrismaClient({
    adapter: new PrismaPg({
      connectionString: `postgresql://fake-user:fake-db-password@127.0.0.1:${String(port)}/fake`,
    }),
  });
  cleanups.push(() => client.$disconnect());
  return client;
}

describe('SEND_EMAIL: delivery', () => {
  it.each<[EmailedAuthTokenPurpose, string, string[]]>([
    [
      'EMAIL_VERIFICATION',
      'Verify your email address for Workaholyx',
      [
        'Welcome to Workaholyx.',
        'Open this link to verify your email address:',
        'LINK',
        'The link works once and expires 24 hours after it was requested.',
        'If you did not create a Workaholyx account, you can ignore this email.',
      ],
    ],
    [
      'PASSWORD_RESET',
      'Reset your Workaholyx password',
      [
        'We received a request to reset the password of your Workaholyx account.',
        'Open this link to choose a new password:',
        'LINK',
        'The link works once and expires 1 hour after it was requested.',
        'If you did not ask for this, you can ignore this email. Your password stays the same.',
      ],
    ],
  ])(
    'sends the %s email to the user with the link of the token row',
    async (purpose, subject, body) => {
      const mail = await addEmailJob(purpose);
      const { runner, log } = worker(MAILPIT);

      expect(await runner.runOnce()).toBe(1);

      expect(await job(mail.jobId)).toMatchObject({
        status: 'SUCCEEDED',
        attempts: 1,
        completed: true,
      });
      const messages = await messagesTo(mail.address);
      expect(messages).toMatchObject([
        {
          from: MAIL_FROM,
          to: [mail.address],
          subject,
          html: '',
          messageId: `send-email.${mail.jobId}@${MESSAGE_ID_DOMAIN}`,
        },
      ]);
      const text = (messages[0]?.text ?? '').replaceAll('\r\n', '\n').trimEnd();
      expect(text).toBe(body.map((line) => (line === 'LINK' ? mail.link : line)).join('\n\n'));

      // The emailed token is the one whose verifier the row stores.
      const emailed = linkOf(text).slice(`${ORIGIN}${PATHS[purpose]}#token=`.length);
      const [row] = await tokensOf(mail.userId);
      expect(Buffer.from(row?.verifier ?? []).equals(tokenVerifier(emailed))).toBe(true);
      // The user's name is in no part of the message, headers included; To is the address alone.
      expect(JSON.stringify(messages)).not.toContain('Fake Name Never Sent');
      expect((messages[0]?.raw ?? '').split(/\r?\n/)).toContain(`To: ${mail.address}`);
      expect(log.events('email.send_failed')).toEqual([]);
      expect(log.events('job.succeeded')).toMatchObject([{ jobId: mail.jobId, attempts: 1 }]);
    },
  );

  it('stores a payload of the token row ID and nothing else', async () => {
    const mail = await addEmailJob();

    expect((await job(mail.jobId)).payload).toEqual({ authTokenId: mail.tokenId });
    expect(authEmailJob(mail.tokenId)).toEqual({
      type: 'SEND_EMAIL',
      payload: { authTokenId: mail.tokenId },
      idempotencyKey: `send-email:${mail.tokenId}`,
      maxAttempts: 8,
    });

    const { runner } = worker(MAILPIT);
    expect(await runner.runOnce()).toBe(1);
    // Sending leaves the payload as it was (and the row holds no token: checked after each test).
    expect(await job(mail.jobId)).toMatchObject({
      status: 'SUCCEEDED',
      payload: { authTokenId: mail.tokenId },
      lastError: null,
    });
  });

  it('sends the identical link again when the worker loses its lease after the server accepted the message', async () => {
    const mail = await addEmailJob();
    const [issued] = await tokensOf(mail.userId);
    const second = worker(MAILPIT);
    const first = worker(MAILPIT);
    let acceptedBeforeReclaim = -1;
    // The first worker: the server accepts its message, and before the result is recorded the
    // lease expires and the second worker claims the job and sends it again.
    const crashing = runnerFor(async (claimed) => {
      const result = await first.handler(claimed);
      acceptedBeforeReclaim = (await messagesTo(mail.address)).length;
      await expireLease(mail.jobId);
      await second.runner.runOnce();
      return result;
    }, first.log);

    expect(await crashing.runOnce()).toBe(1);

    expect(acceptedBeforeReclaim).toBe(1);
    // The first worker's result is fenced off; the job still had attempts left (8).
    expect(first.log.events('job.lease_lost')).toMatchObject([
      { jobId: mail.jobId, attempts: 1, outcome: 'SUCCEEDED' },
    ]);
    expect(second.log.events('job.succeeded')).toMatchObject([{ jobId: mail.jobId, attempts: 2 }]);
    expect(await job(mail.jobId)).toMatchObject({
      status: 'SUCCEEDED',
      attempts: 2,
      generation: 2,
      completed: true,
    });

    const messages = await messagesTo(mail.address);
    expect(messages).toHaveLength(2);
    const [original, repeated] = messages;
    expect(linkOf(original?.text ?? '')).toBe(mail.link);
    expect(linkOf(repeated?.text ?? '')).toBe(mail.link);
    expect(repeated?.text).toBe(original?.text);
    expect(repeated?.messageId).toBe(original?.messageId);
    // No fresh token and no moved expiry.
    expect(await tokensOf(mail.userId)).toEqual([issued]);
    expect(issued).toMatchObject({ id: mail.tokenId, consumed: false });
  });

  it('derives the token with the key version of the row, not the current one', async () => {
    const mail = await addEmailJob('PASSWORD_RESET', ring(1));
    const { runner } = worker(MAILPIT, { keys: ring(1, 2) });

    expect(await runner.runOnce()).toBe(1);

    expect(await job(mail.jobId)).toMatchObject({ status: 'SUCCEEDED', attempts: 1 });
    const [message] = await messagesTo(mail.address);
    expect(linkOf(message?.text ?? '')).toBe(mail.link);
  });
});

/** How a token stops being valid, with the reason the handler logs. */
const NO_LONGER_VALID: [string, string, (tokenId: string) => Promise<unknown>][] = [
  [
    'consumed',
    'TOKEN_CONSUMED',
    (id) => prisma.$executeRaw`UPDATE auth_tokens SET consumed_at = now() WHERE id = ${id}::uuid`,
  ],
  [
    'expired',
    'TOKEN_EXPIRED',
    (id) => prisma.$executeRaw`UPDATE auth_tokens SET expires_at = now() WHERE id = ${id}::uuid`,
  ],
];

describe('SEND_EMAIL: nothing to send', () => {
  it.each(NO_LONGER_VALID)(
    'sends nothing for a token that is %s and ends the job as SUCCEEDED',
    async (_name, reason, change) => {
      const mail = await addEmailJob();
      await change(mail.tokenId);
      const { runner, log } = worker(MAILPIT);

      expect(await runner.runOnce()).toBe(1);

      expect(await job(mail.jobId)).toMatchObject({
        status: 'SUCCEEDED',
        attempts: 1,
        lastError: null,
        completed: true,
      });
      expect(await messagesTo(mail.address)).toEqual([]);
      expect(log.events('email.skipped')).toMatchObject([
        { level: 30, jobId: mail.jobId, authTokenId: mail.tokenId, reason },
      ]);
      expect(log.events('email.send_failed')).toEqual([]);
    },
  );

  // Only Date is faked; the database, the SMTP client and the runner keep real timers.
  it.each<[string, number, boolean]>([
    ['a valid token is sent although the application clock is two days ahead', 2, false],
    ['an expired token is skipped although the application clock is two days behind', -2, true],
  ])('decides expiry in database time: %s', async (_name, days, expired) => {
    const mail = await addEmailJob();
    if (expired) {
      await prisma.$executeRaw`
        UPDATE auth_tokens SET expires_at = now() - interval '1 second'
         WHERE id = ${mail.tokenId}::uuid`;
    }
    const { runner, log } = worker(MAILPIT);
    jest.useFakeTimers({
      now: Date.now() + days * 86_400_000,
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'requestAnimationFrame',
        'cancelAnimationFrame',
        'requestIdleCallback',
        'cancelIdleCallback',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });

    expect(await runner.runOnce()).toBe(1);
    jest.useRealTimers();

    expect(await job(mail.jobId)).toMatchObject({ status: 'SUCCEEDED', attempts: 1 });
    expect(await messagesTo(mail.address)).toHaveLength(expired ? 0 : 1);
    expect(log.events('email.skipped')).toHaveLength(expired ? 1 : 0);
  });

  // The order of the checks: validity comes before the key version.
  it.each(NO_LONGER_VALID)(
    'skips a token that is %s whose key version left the key ring: SUCCEEDED, not DEAD',
    async (_name, reason, change) => {
      const mail = await addEmailJob('EMAIL_VERIFICATION', ring(1));
      await change(mail.tokenId);
      const { runner, log } = worker(MAILPIT, { keys: ring(2) });

      expect(await runner.runOnce()).toBe(1);

      expect(await job(mail.jobId)).toMatchObject({
        status: 'SUCCEEDED',
        attempts: 1,
        lastError: null,
      });
      expect(log.events('email.skipped')).toMatchObject([{ jobId: mail.jobId, reason }]);
      expect(log.events('job.dead')).toEqual([]);
    },
  );

  it('ends the job as DEAD when the key version of the row is no longer in the key ring', async () => {
    const mail = await addEmailJob('EMAIL_VERIFICATION', ring(1));
    const { runner, log } = worker(MAILPIT, { keys: ring(2) });

    expect(await runner.runOnce()).toBe(1);

    expect(await job(mail.jobId)).toMatchObject({
      status: 'DEAD',
      attempts: 1,
      lastError: 'EMAIL_TOKEN_KEY_MISSING',
      completed: true,
    });
    expect(await messagesTo(mail.address)).toEqual([]);
    const dead = log.events('job.dead');
    expect(dead).toMatchObject([{ level: 50, jobId: mail.jobId, code: 'EMAIL_TOKEN_KEY_MISSING' }]);
    // The handler reported a code; no error was thrown, so none is described.
    expect(dead[0]?.errorName).toBeUndefined();
  });

  it.each<[string, () => string]>([
    ['an empty object', () => '{}'],
    ['another key', () => JSON.stringify({ userId: uuidv7() })],
    ['a second key', () => JSON.stringify({ authTokenId: uuidv7(), userId: uuidv7() })],
    ['a value that is not a UUID', () => JSON.stringify({ authTokenId: 'fake-not-a-uuid' })],
    ['a value that is not a string', () => JSON.stringify({ authTokenId: 1 })],
    ['an array', () => JSON.stringify([uuidv7()])],
    ['a string', () => JSON.stringify(uuidv7())],
    ['null', () => 'null'],
  ])('ends a job whose payload is %s as DEAD', async (_name, payload) => {
    const id = await addRawJob(payload());
    const { runner, log } = worker(MAILPIT);

    expect(await runner.runOnce()).toBe(1);

    expect(await job(id)).toMatchObject({
      status: 'DEAD',
      attempts: 1,
      lastError: 'EMAIL_PAYLOAD_INVALID',
    });
    expect(log.events('job.dead')).toMatchObject([{ jobId: id, code: 'EMAIL_PAYLOAD_INVALID' }]);
  });

  it('ends a job whose token row does not exist as DEAD', async () => {
    const { id } = await inTransaction((tx) => enqueueJob(tx, authEmailJob(uuidv7())));
    const { runner } = worker(MAILPIT);

    expect(await runner.runOnce()).toBe(1);

    expect(await job(id)).toMatchObject({
      status: 'DEAD',
      attempts: 1,
      lastError: 'EMAIL_TOKEN_NOT_FOUND',
    });
  });

  // The order of the checks: the purpose comes before validity, so a consumed one is not skipped.
  it.each([
    ['', false],
    [', also a consumed one', true],
  ])('never emails a GOOGLE_LINK token%s: the job ends as DEAD', async (_name, consumed) => {
    const { userId, address } = await addUser();
    const { id } = await inTransaction(async (tx) => {
      const issued = await issueAuthToken(
        tx,
        { env: environment, values: CONFIGURED_VALUES },
        userId,
        'GOOGLE_LINK',
      );
      leakTerms.push(issued.token);
      if (consumed) {
        await tx.$executeRaw`
          UPDATE auth_tokens SET consumed_at = now() WHERE id = ${issued.id}::uuid`;
      }
      return enqueueJob(tx, authEmailJob(issued.id));
    });
    const { runner, log } = worker(MAILPIT);

    expect(await runner.runOnce()).toBe(1);

    expect(await job(id)).toMatchObject({
      status: 'DEAD',
      attempts: 1,
      lastError: 'EMAIL_PURPOSE_NOT_EMAILED',
    });
    expect(log.events('email.skipped')).toEqual([]);
    expect(await messagesTo(address)).toEqual([]);
  });
});

describe('SEND_EMAIL: provider faults', () => {
  it('a closed SMTP port: the job is retried later with a fixed code', async () => {
    const mail = await addEmailJob();
    const { runner, log } = worker(`smtp://127.0.0.1:${String(await closedPort())}`);

    expect(await runner.runOnce()).toBe(1);

    expectFirstRetry(await job(mail.jobId), 'EMAIL_CONNECTION_FAILED');
    expect(await messagesTo(mail.address)).toEqual([]);
    expect(log.events('email.send_failed')).toMatchObject([
      {
        level: 40,
        jobId: mail.jobId,
        authTokenId: mail.tokenId,
        code: 'EMAIL_CONNECTION_FAILED',
        smtpCode: 'ESOCKET',
      },
    ]);
    const retries = log.events('job.retry');
    expect(retries).toMatchObject([{ jobId: mail.jobId, code: 'EMAIL_CONNECTION_FAILED' }]);
    // The transport error did not reach the runner.
    expect(retries[0]?.errorName).toBeUndefined();
  });

  it.each<[string, Front['mode'], Partial<SmtpTimeouts>]>([
    ['accepts the connection and never answers', 'silent', { greetingMs: 400 }],
    ['greets and then never answers (the idle limit)', 'greeting', { socketMs: 400 }],
    ['greets and then never answers (the limit for one send)', 'greeting', { sendMs: 400 }],
  ])(
    'a server that %s: a retry within the timeout, then SUCCEEDED once the server answers',
    async (_name, mode, limit) => {
      const mail = await addEmailJob();
      const front = await startFront(mode);
      const { runner, log } = worker(`smtp://127.0.0.1:${String(front.port)}`, {
        timeouts: { ...SMTP_TIMEOUTS, ...limit },
      });

      const started = performance.now();
      expect(await runner.runOnce()).toBe(1);
      const elapsed = performance.now() - started;

      // The server was reached, and the handler gave up at the limit the test set, far below
      // the default limits (10 s and 30 s).
      expect(front.sockets.length).toBeGreaterThanOrEqual(1);
      expect(elapsed).toBeGreaterThanOrEqual(390);
      expect(elapsed).toBeLessThan(5_000);
      expectFirstRetry(await job(mail.jobId), 'EMAIL_TIMEOUT');
      expect(log.events('email.send_failed')).toMatchObject([
        { jobId: mail.jobId, code: 'EMAIL_TIMEOUT' },
      ]);
      expect(await messagesTo(mail.address)).toEqual([]);

      // The provider recovers: the same handler and transport, the same port, Mailpit behind it.
      front.mode = 'mailpit';
      await makeDue(mail.jobId);
      expect(await runner.runOnce()).toBe(1);

      expect(await job(mail.jobId)).toMatchObject({
        status: 'SUCCEEDED',
        attempts: 2,
        completed: true,
      });
      const messages = await messagesTo(mail.address);
      expect(messages).toHaveLength(1);
      expect(linkOf(messages[0]?.text ?? '')).toBe(mail.link);
    },
  );

  it.each<[string, Script, string, string, number | undefined, string]>([
    [
      'refuses the recipient for good',
      { replies: { 'RCPT TO': '550 5.1.1 no such user ADDRESS' } },
      'DEAD',
      'EMAIL_RECIPIENT_REJECTED',
      550,
      '',
    ],
    [
      'refuses the recipient for now',
      { replies: { 'RCPT TO': '451 4.7.1 try again later ADDRESS' } },
      'FAILED_RETRYABLE',
      'EMAIL_REJECTED_TEMPORARY',
      451,
      '',
    ],
    [
      'refuses the sender for good',
      { replies: { 'MAIL FROM': '550 5.7.1 sender refused' } },
      'DEAD',
      'EMAIL_REJECTED_PERMANENT',
      550,
      '',
    ],
    [
      'refuses the message for good',
      { replies: { '.': '554 5.6.0 message refused ADDRESS' } },
      'DEAD',
      'EMAIL_REJECTED_PERMANENT',
      554,
      '',
    ],
    [
      'refuses the message for now',
      { replies: { '.': '452 4.3.1 mailbox busy' } },
      'FAILED_RETRYABLE',
      'EMAIL_REJECTED_TEMPORARY',
      452,
      '',
    ],
    [
      'answers 503 to the message',
      { replies: { DATA: '503 5.5.1 bad sequence' } },
      'FAILED_RETRYABLE',
      'EMAIL_REJECTED_TEMPORARY',
      503,
      '',
    ],
    [
      'refuses the credentials',
      { auth: true, replies: { AUTH: '535 5.7.8 credentials refused' } },
      'FAILED_RETRYABLE',
      'EMAIL_AUTH_FAILED',
      535,
      'fake-smtp-user:fake-smtp-password@',
    ],
    [
      'refuses this client in its greeting',
      { greeting: '554 5.7.1 no service for this client' },
      'FAILED_RETRYABLE',
      'EMAIL_SEND_FAILED',
      554,
      '',
    ],
    [
      'asks for a login the URL does not carry',
      { replies: { 'MAIL FROM': '530 5.7.0 authentication required' } },
      'FAILED_RETRYABLE',
      'EMAIL_AUTH_FAILED',
      530,
      '',
    ],
  ])('a server that %s', async (_name, script, status, code, responseCode, credentials) => {
    const mail = await addEmailJob();
    // The server's answers repeat the recipient: their text must not reach a log line.
    const replies = Object.fromEntries(
      Object.entries(script.replies ?? {}).map(([command, reply]) => [
        command,
        reply.replace('ADDRESS', mail.address),
      ]),
    );
    const port = await startSmtp({ ...script, replies });
    if (credentials !== '') leakTerms.push('fake-smtp-password');
    const { runner, log } = worker(`smtp://${credentials}127.0.0.1:${String(port)}`);

    expect(await runner.runOnce()).toBe(1);

    expect(await job(mail.jobId)).toMatchObject({
      status,
      attempts: 1,
      lastError: code,
      completed: status === 'DEAD',
    });
    expect(log.events('email.send_failed')).toMatchObject([
      { level: 40, jobId: mail.jobId, authTokenId: mail.tokenId, code, responseCode },
    ]);
    expect(log.events(status === 'DEAD' ? 'job.dead' : 'job.retry')).toMatchObject([
      { jobId: mail.jobId, code },
    ]);
  });

  it('a server without STARTTLS behind a name that is not this machine by name: no login and no message in clear text', async () => {
    const mail = await addEmailJob();
    const received: string[] = [];
    const port = await startSmtp({ auth: true, received });
    leakTerms.push('fake-smtp-password');
    // 0.0.0.0 reaches this machine, and it is not localhost, 127.0.0.1 or [::1].
    const { runner, log } = worker(
      `smtp://fake-smtp-user:fake-smtp-password@0.0.0.0:${String(port)}`,
    );

    expect(await runner.runOnce()).toBe(1);

    expect(received).toEqual(['EHLO', 'STARTTLS']);
    expectFirstRetry(await job(mail.jobId), 'EMAIL_TLS_FAILED');
    expect(log.events('email.send_failed')).toMatchObject([
      { jobId: mail.jobId, code: 'EMAIL_TLS_FAILED' },
    ]);
  });

  it('a database that does not answer the handler: the error reaches the runner, which retries', async () => {
    const mail = await addEmailJob();
    const { runner, log } = worker(MAILPIT, { client: await unreachableDatabase() });

    expect(await runner.runOnce()).toBe(1);

    expectFirstRetry(await job(mail.jobId), 'HANDLER_ERROR');
    expect(log.events('job.retry')).toMatchObject([
      {
        jobId: mail.jobId,
        code: 'HANDLER_ERROR',
        errorName: 'PrismaClientKnownRequestError',
        dbKind: 'DatabaseNotReachable',
      },
    ]);
    expect(await messagesTo(mail.address)).toEqual([]);
  });
});

type SmtpCase = [
  string,
  string,
  { host: string; port?: number; secure: boolean; requireTLS: boolean },
];

describe('smtpOptions', () => {
  it.each<SmtpCase>([
    [
      'smtps: TLS from the start',
      'smtps://mail.example.test',
      { host: 'mail.example.test', port: undefined, secure: true, requireTLS: false },
    ],
    [
      'smtp to another host: STARTTLS required',
      'smtp://mail.example.test:587',
      { host: 'mail.example.test', port: 587, secure: false, requireTLS: true },
    ],
    [
      'smtp to an address that is not loopback: STARTTLS required',
      'smtp://10.250.0.20:25',
      { host: '10.250.0.20', port: 25, secure: false, requireTLS: true },
    ],
    // Names that only look like this machine: the match is exact, so STARTTLS is required.
    ...['localhost.', 'localhost.example.test', '127.0.0.1.example.test', '0.0.0.0', '127.1'].map(
      (host): SmtpCase => [
        `smtp to ${host}: STARTTLS required`,
        `smtp://${host}:1025`,
        { host, port: 1025, secure: false, requireTLS: true },
      ],
    ),
    [
      'smtp to the IPv4-mapped loopback address: STARTTLS required',
      'smtp://[::ffff:127.0.0.1]:1025',
      { host: '::ffff:7f00:1', port: 1025, secure: false, requireTLS: true },
    ],
    [
      'smtp to 127.0.0.1: plain allowed',
      'smtp://127.0.0.1:1025',
      { host: '127.0.0.1', port: 1025, secure: false, requireTLS: false },
    ],
    [
      'smtp to localhost in any case: plain allowed',
      'smtp://LocalHost:1025',
      { host: 'LocalHost', port: 1025, secure: false, requireTLS: false },
    ],
    [
      'smtp to [::1]: plain allowed',
      'smtp://[::1]:1025',
      { host: '::1', port: 1025, secure: false, requireTLS: false },
    ],
    [
      'options in the query string are not read',
      'smtp://mail.example.test:587?requireTLS=false&ignoreTLS=true&tls.rejectUnauthorized=false&secure=false',
      { host: 'mail.example.test', port: 587, secure: false, requireTLS: true },
    ],
  ])('%s', (_name, url, expected) => {
    const options = smtpOptions(url);

    expect(options).toMatchObject(expected);
    // Nothing but these: no `tls`, no `ignoreTLS`, no `opportunisticTLS`, no `url`.
    expect(Object.keys(options).sort()).toEqual([
      'auth',
      'connectionTimeout',
      'disableFileAccess',
      'disableUrlAccess',
      'dnsTimeout',
      'greetingTimeout',
      'host',
      'port',
      'requireTLS',
      'secure',
      'socketTimeout',
    ]);
    expect(options).toMatchObject({
      auth: undefined,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
  });

  it('reads percent-encoded credentials and the timeouts it is given', () => {
    const options = smtpOptions('smtps://fake%40user:fake%2Fpassword@mail.example.test:465', {
      connectionMs: 1,
      greetingMs: 2,
      socketMs: 3,
      dnsMs: 4,
      sendMs: 5,
    });

    expect(options).toMatchObject({
      auth: { user: 'fake@user', pass: 'fake/password' },
      connectionTimeout: 1,
      greetingTimeout: 2,
      socketTimeout: 3,
      dnsTimeout: 4,
    });
  });
});

describe('the Mailpit helper', () => {
  it('accepts plain SMTP to this machine only, and never prints the URL', () => {
    expect(mailpitSmtpUrl('smtp://127.0.0.1:1025')).toBe('smtp://127.0.0.1:1025');
    for (const url of [
      undefined,
      'smtps://127.0.0.1:465',
      'smtp://fake-smtp-user:fake-smtp-password@smtp.example.test:587',
      'smtp://127.0.0.1.example.test:1025',
    ]) {
      expect(() => mailpitSmtpUrl(url)).toThrow(/^SMTP_URL must be the Compose Mailpit/);
      expect(() => mailpitSmtpUrl(url)).not.toThrow(/fake-smtp|example\.test|465/);
    }
  });

  it('orders messages by time, not by the text of the time', () => {
    const second = '2026-01-01T00:00:45';
    const created = [`${second}.567Z`, `${second}.56Z`, `${second}.5Z`, `${second}.499Z`];

    expect(oldestFirst(created.map((Created) => ({ Created })))).toEqual(
      [`${second}.499Z`, `${second}.5Z`, `${second}.56Z`, `${second}.567Z`].map((Created) => ({
        Created,
      })),
    );
  });
});

describe('SEND_EMAIL constants', () => {
  it('holds the agreed timeouts, and one send ends inside the handler time limit', () => {
    expect(SMTP_TIMEOUTS).toEqual({
      connectionMs: 10_000,
      greetingMs: 10_000,
      socketMs: 10_000,
      dnsMs: 5_000,
      sendMs: 30_000,
    });
    expect(SMTP_TIMEOUTS.sendMs).toBeLessThan(JOB_RUNNER_DEFAULTS.handlerTimeoutMs);
    expect(SEND_EMAIL_MAX_ATTEMPTS).toBe(8);
  });

  it('uses codes the runner stores as they are', () => {
    const codes = Object.values(SEND_EMAIL_CODE);
    expect(codes).toHaveLength(12);
    expect(new Set(codes).size).toBe(12);
    expect(codes.filter((code) => !JOB_ERROR_CODE.test(code))).toEqual([]);
  });
});

interface InvitationJob {
  readonly invitationId: string;
  readonly jobId: string;
  readonly address: string;
  readonly organizationName: string;
  readonly workspaceName: string | null;
  readonly link: string;
}

/**
 * An organization and one pending invitation with its job, the invitation and the job committed
 * in one transaction as the invitation route writes them: the verifier of the token derived from
 * the row ID. With `workspaceName`, a workspace of that name (the phase's `insertWorkspace`
 * fixture, committed before) and a workspace invitation.
 */
async function addInvitationJob(
  options: {
    role?: 'OWNER' | 'MEMBER';
    name?: string;
    workspaceName?: string;
    keys?: TokenKeyRing;
  } = {},
): Promise<InvitationJob> {
  const { userId: ownerId } = await addUser();
  const keys = options.keys ?? environment.emailedTokenKeys;
  const organizationId = uuidv7();
  const invitationId = uuidv7();
  const organizationName = options.name ?? `Organization ${organizationId}`;
  const address = `invitee-${invitationId}@example.test`;
  const token = deriveEmailedToken(keys, keys.currentVersion, 'INVITATION', invitationId);
  const workspaceName = options.workspaceName ?? null;
  await prisma.$executeRaw`
    INSERT INTO organizations (id, name, created_by_user_id, updated_at)
    VALUES (${organizationId}::uuid, ${organizationName}, ${ownerId}::uuid, now())`;
  let workspaceId: string | null = null;
  if (workspaceName !== null) {
    const client = new Client({ connectionString: db.url });
    await client.connect();
    try {
      workspaceId = await insertWorkspace(client, {
        organizationId,
        createdByUserId: ownerId,
        name: workspaceName,
      });
    } finally {
      await client.end();
    }
  }
  const jobId = await inTransaction(async (tx) => {
    await tx.$executeRaw`
      INSERT INTO invitations (id, organization_id, workspace_id, email, role, inviter_user_id,
                               token_verifier, token_key_version, status, expires_at)
      VALUES (${invitationId}::uuid, ${organizationId}::uuid, ${workspaceId}::uuid, ${address},
              ${options.role ?? 'MEMBER'}::role, ${ownerId}::uuid, ${tokenVerifier(token)},
              ${keys.currentVersion}, 'PENDING', now() + interval '7 days')`;
    return (await enqueueJob(tx, invitationEmailJob(invitationId))).id;
  });
  const link = `${ORIGIN}/accept-invitation#token=${token}`;
  leakTerms.push(
    address,
    token,
    link,
    organizationName,
    ...(workspaceName === null ? [] : [workspaceName]),
  );
  return { invitationId, jobId, address, organizationName, workspaceName, link };
}

async function invitationVerifier(invitationId: string): Promise<Buffer> {
  const [row] = await prisma.$queryRaw<{ verifier: Uint8Array }[]>`
    SELECT token_verifier AS verifier FROM invitations WHERE id = ${invitationId}::uuid`;
  return Buffer.from(row?.verifier ?? []);
}

describe('SEND_EMAIL: invitations', () => {
  it.each<['OWNER' | 'MEMBER', string]>([
    ['OWNER', 'an owner'],
    ['MEMBER', 'a member'],
  ])(
    'sends the %s invitation to the invited address with the organization, the role and the link of the row',
    async (role, roleText) => {
      const mail = await addInvitationJob({ role });
      const { runner, log } = worker(MAILPIT);

      expect(await runner.runOnce()).toBe(1);

      expect(await job(mail.jobId)).toMatchObject({
        status: 'SUCCEEDED',
        attempts: 1,
        payload: { invitationId: mail.invitationId },
      });
      const messages = await messagesTo(mail.address);
      expect(messages).toMatchObject([
        {
          from: MAIL_FROM,
          to: [mail.address],
          subject: 'You are invited to join an organization on Workaholyx',
          html: '',
          messageId: `send-email.${mail.jobId}@${MESSAGE_ID_DOMAIN}`,
        },
      ]);
      const text = (messages[0]?.text ?? '').replaceAll('\r\n', '\n').trimEnd();
      expect(text).toBe(
        [
          `You are invited to join the organization "${mail.organizationName}" on Workaholyx as ${roleText}.`,
          'Open this link to accept the invitation:',
          mail.link,
          'Sign in or create an account with this email address to accept it. The invitation expires 7 days after it was sent.',
          'If you did not expect this invitation, you can ignore this email.',
        ].join('\n\n'),
      );
      // The emailed token is the one whose verifier the row stores.
      const emailed = linkOf(text).slice(`${ORIGIN}/accept-invitation#token=`.length);
      expect((await invitationVerifier(mail.invitationId)).equals(tokenVerifier(emailed))).toBe(
        true,
      );
      expect(log.events('job.succeeded')).toMatchObject([{ jobId: mail.jobId, attempts: 1 }]);
    },
  );

  it('folds line breaks and control characters in the organization name, so the name adds no line to the body', async () => {
    // Short enough for the column's length limit.
    const name = `Acme\n\n${ORIGIN}/x\r\nA\u0085B\u2028C\u000bD\u0007End`;
    const folded = `Acme ${ORIGIN}/x A B C D End`;
    const mail = await addInvitationJob({ name });
    const { runner } = worker(MAILPIT);

    expect(await runner.runOnce()).toBe(1);

    const [message] = await messagesTo(mail.address);
    const text = (message?.text ?? '').replaceAll('\r\n', '\n');
    expect(linkOf(text)).toBe(mail.link);
    expect(text.split('\n')[0]).toBe(
      `You are invited to join the organization "${folded}" on Workaholyx as a member.`,
    );
    expect(message?.subject).toBe('You are invited to join an organization on Workaholyx');
  });

  it.each<['OWNER' | 'MEMBER', string]>([
    ['OWNER', 'an owner'],
    ['MEMBER', 'a member'],
  ])(
    'sends the %s workspace invitation naming the workspace and its organization, under the workspace subject',
    async (role, roleText) => {
      const mail = await addInvitationJob({ role, workspaceName: `Workspace ${uuidv7()}` });
      const { runner } = worker(MAILPIT);

      expect(await runner.runOnce()).toBe(1);

      expect(await job(mail.jobId)).toMatchObject({ status: 'SUCCEEDED', attempts: 1 });
      const messages = await messagesTo(mail.address);
      expect(messages).toMatchObject([
        { to: [mail.address], subject: 'You are invited to join a workspace on Workaholyx' },
      ]);
      const text = (messages[0]?.text ?? '').replaceAll('\r\n', '\n').trimEnd();
      expect(text).toBe(
        [
          `You are invited to join the workspace "${mail.workspaceName ?? ''}" of the organization "${mail.organizationName}" on Workaholyx as ${roleText}.`,
          'Open this link to accept the invitation:',
          mail.link,
          'Sign in or create an account with this email address to accept it. The invitation expires 7 days after it was sent.',
          'If you did not expect this invitation, you can ignore this email.',
        ].join('\n\n'),
      );
    },
  );

  it('folds line breaks and control characters in the workspace name as in the organization name', async () => {
    const workspaceName = `Design\n\n${ORIGIN}/x\r\nA\u0085B\u2028C\u000bD\u0007End`;
    const mail = await addInvitationJob({ name: 'Acme\nCorp', workspaceName });
    const { runner } = worker(MAILPIT);

    expect(await runner.runOnce()).toBe(1);

    const [message] = await messagesTo(mail.address);
    const text = (message?.text ?? '').replaceAll('\r\n', '\n');
    expect(linkOf(text)).toBe(mail.link);
    expect(text.split('\n')[0]).toBe(
      `You are invited to join the workspace "Design ${ORIGIN}/x A B C D End" of the organization "Acme Corp" on Workaholyx as a member.`,
    );
  });

  it('stores a payload of the invitation ID and nothing else', async () => {
    const mail = await addInvitationJob();

    expect(invitationEmailJob(mail.invitationId)).toEqual({
      type: 'SEND_EMAIL',
      payload: { invitationId: mail.invitationId },
      idempotencyKey: `send-email:invitation:${mail.invitationId}`,
      maxAttempts: 8,
    });
    expect((await job(mail.jobId)).payload).toEqual({ invitationId: mail.invitationId });
  });

  it.each([
    ['an organization', undefined],
    ['a workspace', 'Workspace retried'],
  ])(
    'sends the identical %s invitation again when the worker loses its lease after the server accepted the message',
    async (_scope, workspaceName) => {
      const mail = await addInvitationJob({ workspaceName });
      const second = worker(MAILPIT);
      const first = worker(MAILPIT);
      let acceptedBeforeReclaim = -1;
      const crashing = runnerFor(async (claimed) => {
        const result = await first.handler(claimed);
        acceptedBeforeReclaim = (await messagesTo(mail.address)).length;
        await expireLease(mail.jobId);
        await second.runner.runOnce();
        return result;
      }, first.log);
      const verifier = await invitationVerifier(mail.invitationId);

      expect(await crashing.runOnce()).toBe(1);

      expect(acceptedBeforeReclaim).toBe(1);
      expect(first.log.events('job.lease_lost')).toMatchObject([{ jobId: mail.jobId }]);
      expect(await job(mail.jobId)).toMatchObject({ status: 'SUCCEEDED', attempts: 2 });
      const messages = await messagesTo(mail.address);
      expect(messages).toHaveLength(2);
      const [original, repeated] = messages;
      expect(linkOf(original?.text ?? '')).toBe(mail.link);
      expect(linkOf(repeated?.text ?? '')).toBe(mail.link);
      expect(repeated?.text).toBe(original?.text);
      expect(repeated?.messageId).toBe(original?.messageId);
      // No new token: the row is the one the first send derived from.
      expect(await invitationVerifier(mail.invitationId)).toEqual(verifier);
    },
  );

  it.each<[string, string, (id: string) => Promise<unknown>]>([
    [
      'cancelled',
      'INVITATION_NOT_PENDING',
      (id) => prisma.$executeRaw`
        UPDATE invitations SET status = 'CANCELLED', closed_at = now() WHERE id = ${id}::uuid`,
    ],
    [
      'superseded',
      'INVITATION_NOT_PENDING',
      (id) => prisma.$executeRaw`
        UPDATE invitations SET status = 'SUPERSEDED', closed_at = now() WHERE id = ${id}::uuid`,
    ],
    [
      'expired',
      'INVITATION_EXPIRED',
      (id) => prisma.$executeRaw`
        UPDATE invitations SET expires_at = now() - interval '1 second' WHERE id = ${id}::uuid`,
    ],
  ])(
    'sends nothing for an invitation that is %s and ends the job as SUCCEEDED',
    async (_name, reason, change) => {
      const mail = await addInvitationJob();
      await change(mail.invitationId);
      const { runner, log } = worker(MAILPIT);

      expect(await runner.runOnce()).toBe(1);

      expect(await job(mail.jobId)).toMatchObject({
        status: 'SUCCEEDED',
        attempts: 1,
        lastError: null,
      });
      expect(await messagesTo(mail.address)).toEqual([]);
      expect(log.events('email.skipped')).toMatchObject([
        { jobId: mail.jobId, invitationId: mail.invitationId, reason },
      ]);
    },
  );

  it.each<[string, () => string]>([
    ['both keys', () => JSON.stringify({ authTokenId: uuidv7(), invitationId: uuidv7() })],
    ['an invitation ID that is not a UUID', () => JSON.stringify({ invitationId: 'fake-id' })],
    [
      'an invitation ID and another key',
      () => JSON.stringify({ invitationId: uuidv7(), x: uuidv7() }),
    ],
  ])('ends a job whose payload holds %s as DEAD', async (_name, payload) => {
    const id = await addRawJob(payload());
    const { runner } = worker(MAILPIT);

    expect(await runner.runOnce()).toBe(1);

    expect(await job(id)).toMatchObject({ status: 'DEAD', lastError: 'EMAIL_PAYLOAD_INVALID' });
  });

  it('ends a job whose invitation does not exist as DEAD', async () => {
    const { id } = await inTransaction((tx) => enqueueJob(tx, invitationEmailJob(uuidv7())));
    const { runner } = worker(MAILPIT);

    expect(await runner.runOnce()).toBe(1);

    expect(await job(id)).toMatchObject({
      status: 'DEAD',
      attempts: 1,
      lastError: 'EMAIL_TOKEN_NOT_FOUND',
    });
  });

  it('ends the job as DEAD when the key version of the invitation is no longer in the key ring', async () => {
    const mail = await addInvitationJob({ keys: ring(1) });
    const { runner } = worker(MAILPIT, { keys: ring(2) });

    expect(await runner.runOnce()).toBe(1);

    expect(await job(mail.jobId)).toMatchObject({
      status: 'DEAD',
      lastError: 'EMAIL_TOKEN_KEY_MISSING',
    });
    expect(await messagesTo(mail.address)).toEqual([]);
  });

  it('derives the invitation token with the key version of the row, not the current one', async () => {
    const mail = await addInvitationJob({ keys: ring(1) });
    const { runner } = worker(MAILPIT, { keys: ring(1, 2) });

    expect(await runner.runOnce()).toBe(1);

    const [message] = await messagesTo(mail.address);
    expect(linkOf(message?.text ?? '')).toBe(mail.link);
  });
});
