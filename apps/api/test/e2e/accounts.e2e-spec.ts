// Registration, sign-in, sign-out and the current user through the real AppModule and the
// production HTTP setup on real PostgreSQL: what a registration commits (and that a failure
// before COMMIT leaves nothing), concurrent registration of one email shown waiting in
// PostgreSQL, the one answer for every failed sign-in, requiresReset (V-09), session rotation,
// the user-row lock a sign-in holds to COMMIT and reads the credential under, password work
// with no transaction open, the cookie attributes and lifetime, each rate limit, and no email
// address, password, token or cookie in any log line.
import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import {
  type CurrentUser,
  currentUserSchema,
  type ErrorCode,
  errorEnvelopeSchema,
  successEnvelopeSchema,
} from '@workaholyx/contracts';
import request, { type Response } from 'supertest';
import { z } from 'zod';
import { AppModule } from '../../src/app.module';
import { AppConfig, parseEnvironment } from '../../src/common/config/config.module';
import {
  CONFIGURED_VALUES,
  type ConfiguredValues,
} from '../../src/common/config/configured-values';
import { runInTransaction, setTransactionHooks } from '../../src/common/database/transaction';
import { configureApp } from '../../src/common/http/configure-app';
import { RateLimiter } from '../../src/common/http/rate-limit';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { ApiLogger, createJsonLogger } from '../../src/common/logging/logger.module';
import { AccountsService } from '../../src/modules/identity/accounts.service';
import * as passwords from '../../src/modules/identity/passwords';
import { createSession } from '../../src/modules/identity/sessions';
import { connectTestDatabase, type TestDatabase, workerKey } from '../integration/database';
import { backendPid, type Barrier, installBarrier, waitUntilBlocked } from '../support/barrier';

const PUBLIC_ORIGIN = 'https://app.workaholyx.test';
const OTHER_ORIGIN = 'https://attacker.example.test';
const PEER = '127.0.0.1';
const NAME = 'Test User';
// Obviously fake, and long enough for the password policy.
const PASSWORD = 'fake-password-for-tests-0001';
const WRONG_PASSWORD = 'fake-wrong-password-0002';
const NEW_PASSWORD = 'fake-new-password-0003';

// The security settings of this task, written out here and not imported from the source.
const COOKIE_NAME = '__Host-workaholyx-session';
const SET_COOKIE =
  /^__Host-workaholyx-session=([A-Za-z0-9_-]{43}); Max-Age=2592000; Path=\/; HttpOnly; Secure; SameSite=Lax$/;
const CLEARED_COOKIE =
  '__Host-workaholyx-session=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax';
const REGISTER_IP_LIMIT = { name: 'auth.register.ip', limit: 10, windowSeconds: 3600 };
const LOGIN_IP_LIMIT = { name: 'auth.login.ip', limit: 30, windowSeconds: 600 };
const LOGIN_EMAIL_LIMIT = { name: 'auth.login.email', limit: 10, windowSeconds: 600 };
const LONGEST_WINDOW_MS = 3_600_000;

const userEnvelope = successEnvelopeSchema(currentUserSchema);
const logLineSchema = z.looseObject({ event: z.string().optional() });

let db: TestDatabase;
let app: NestExpressApplication;
let server: Server;
/** The limiter's clock, in milliseconds; a test moves it instead of waiting. */
let clock = 1_000;
let barrier: Barrier | undefined;
let restoreHooks: (() => void) | undefined;
/** A second application with other configured values, closed after the test that starts it. */
let secondApp: NestExpressApplication | undefined;
const transcript: string[] = [];
/** Every value no log line may hold: email addresses, passwords, session tokens. */
const secrets: string[] = [PASSWORD, WRONG_PASSWORD, NEW_PASSWORD];

/** The real AppModule on this worker's database with the production HTTP setup. */
async function startApp(values: ConfiguredValues): Promise<NestExpressApplication> {
  const logger = new ApiLogger(
    createJsonLogger({ write: (line: string) => transcript.push(line) }),
  );
  const config = new AppConfig(
    parseEnvironment({ ...process.env, DATABASE_URL: db.url, PUBLIC_ORIGIN }),
    values,
  );
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(AppConfig)
    .useValue(config)
    .overrideProvider(ApiLogger)
    .useValue(logger)
    .overrideProvider(RateLimiter)
    .useValue(new RateLimiter(() => clock))
    .compile();
  const started = module.createNestApplication<NestExpressApplication>({ logger });
  configureApp(started, config);
  await started.listen(0, PEER);
  return started;
}

beforeAll(async () => {
  db = await connectTestDatabase(`e2e_${workerKey()}`);
  app = await startApp(CONFIGURED_VALUES);
  server = app.getHttpServer();
});

// Every request comes from one address, so each test starts after every window has ended.
beforeEach(() => {
  clock += LONGEST_WINDOW_MS + 1;
});

afterEach(async () => {
  barrier?.restore();
  barrier = undefined;
  restoreHooks?.();
  restoreHooks = undefined;
  jest.restoreAllMocks();
  await secondApp?.close();
  secondApp = undefined;
});

afterAll(async () => {
  await app.close();
  await db.disconnect();
});

function api(target: Server = server): ReturnType<typeof request> {
  const { port } = target.address() as AddressInfo;
  return request(`http://${PEER}:${String(port)}`);
}

/** A fresh fake address, recorded as a value no log line may hold. */
function fakeEmail(domain = 'example.test'): string {
  const email = `user-${uuidv7()}@${domain}`;
  secrets.push(email);
  return email;
}

const cookie = (token: string): string => `${COOKIE_NAME}=${token}`;
const verifierOf = (token: string): Buffer => createHash('sha256').update(token, 'utf8').digest();

/** The session token of the one Set-Cookie header, after checking every attribute. */
function sessionTokenOf(response: Response, pattern: RegExp = SET_COOKIE): string {
  const cookies = response.get('Set-Cookie') ?? [];
  expect(cookies).toHaveLength(1);
  const token = pattern.exec(cookies[0] ?? '')?.[1];
  if (token === undefined) throw new Error('The Set-Cookie header is not the session cookie.');
  secrets.push(token);
  return token;
}

function expectUser(response: Response, status: 200 | 201): CurrentUser {
  expect(response.status).toBe(status);
  const body = userEnvelope.parse(response.body);
  expect(body).toMatchObject({ errors: null, code: 'OK', status });
  expect(response.headers['cache-control']).toBe('no-store');
  return body.data;
}

function expectError(response: Response, code: ErrorCode, status: number): void {
  expect(response.status).toBe(status);
  const body = errorEnvelopeSchema.parse(response.body);
  expect(body).toMatchObject({ data: null, code, status });
  expect(response.get('Set-Cookie')).toBeUndefined();
}

function expectFields(response: Response, fields: string[]): void {
  expectError(response, 'VALIDATION_ERROR', 400);
  const body = errorEnvelopeSchema.parse(response.body);
  expect(body.errors.every((item) => item.code === 'VALIDATION_ERROR')).toBe(true);
  expect(body.errors.map((item) => item.field).sort()).toEqual(fields);
}

function expectLimited(response: Response, waitSeconds: number): void {
  expectError(response, 'RATE_LIMITED', 429);
  expect(errorEnvelopeSchema.parse(response.body).errors).toEqual([
    { code: 'RATE_LIMITED', field: null, message: 'Too many requests' },
  ]);
  expect(response.headers['retry-after']).toBe(String(waitSeconds));
}

interface Account {
  readonly userId: string;
  readonly email: string;
  /** The session token of the registration. */
  readonly token: string;
}

/** Registers a fresh account through the API. */
async function account(): Promise<Account> {
  const email = fakeEmail();
  const response = await api()
    .post('/auth/register')
    .send({ name: NAME, email, password: PASSWORD });
  const user = expectUser(response, 201);
  return { userId: user.id, email, token: sessionTokenOf(response) };
}

function signIn(email: string, password: string = PASSWORD): request.Test {
  return api().post('/auth/login').send({ email, password });
}

/** A user with a linked Google account and no password credential. */
async function googleOnlyUser(): Promise<{ userId: string; email: string }> {
  const userId = uuidv7();
  const email = fakeEmail();
  await db.prisma.$executeRaw`
    INSERT INTO users (id, email, name, updated_at)
    VALUES (${userId}::uuid, ${email}, ${NAME}, now())`;
  await db.prisma.$executeRaw`
    INSERT INTO google_identities (id, user_id, provider_subject)
    VALUES (${uuidv7()}::uuid, ${userId}::uuid, ${`fake-google-subject-${userId}`})`;
  return { userId, email };
}

interface Counts {
  users: number;
  credentials: number;
  tokens: number;
  jobs: number;
  sessions: number;
}

/** Committed row counts, read on the test's own connection. */
async function counts(): Promise<Counts> {
  const [row] = await db.prisma.$queryRaw<Counts[]>`
    SELECT (SELECT count(*)::int FROM users) AS users,
           (SELECT count(*)::int FROM password_credentials) AS credentials,
           (SELECT count(*)::int FROM auth_tokens) AS tokens,
           (SELECT count(*)::int FROM jobs) AS jobs,
           (SELECT count(*)::int FROM sessions) AS sessions`;
  if (row === undefined) throw new Error('The count query returned no row.');
  return row;
}

async function usersWithEmail(email: string): Promise<number> {
  const [row] = await db.prisma.$queryRaw<{ count: number }[]>`
    SELECT count(*)::int AS count FROM users WHERE email = ${email}::citext`;
  return row?.count ?? -1;
}

interface SessionState {
  userId: string;
  revoked: boolean;
}

async function sessionState(token: string): Promise<SessionState> {
  const [row] = await db.prisma.$queryRaw<SessionState[]>`
    SELECT user_id AS "userId", revoked_at IS NOT NULL AS revoked
      FROM sessions WHERE token_verifier = ${verifierOf(token)}`;
  if (row === undefined) throw new Error('No session row for this token.');
  return row;
}

async function sessionsOf(userId: string): Promise<number> {
  const [row] = await db.prisma.$queryRaw<{ count: number }[]>`
    SELECT count(*)::int AS count FROM sessions WHERE user_id = ${userId}::uuid`;
  return row?.count ?? -1;
}

/** The one backend of this worker's database whose transaction is open and idle. */
async function idleInTransactionPid(): Promise<number> {
  const rows = await db.prisma.$queryRaw<{ pid: number }[]>`
    SELECT pid FROM pg_stat_activity
     WHERE datname = current_database() AND state = 'idle in transaction'`;
  expect(rows).toHaveLength(1);
  return rows[0]?.pid ?? -1;
}

/**
 * The one backend of this worker's database that waits on a lock, read from PostgreSQL. The
 * interval only paces the queries; waitUntilBlocked then gives the evidence for that backend.
 */
async function lockWaiterPid(): Promise<number> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const rows = await db.prisma.$queryRaw<{ pid: number }[]>`
      SELECT pid FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (rows.length > 1) throw new Error('More than one backend waits on a lock.');
    if (rows[0] !== undefined) return rows[0].pid;
    if (Date.now() > deadline) throw new Error('No backend of this database waited on a lock.');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** The states of the other client backends of this worker's database with a transaction open. */
async function openTransactions(): Promise<string[]> {
  const rows = await db.prisma.$queryRaw<{ state: string }[]>`
    SELECT state FROM pg_stat_activity
     WHERE datname = current_database() AND backend_type = 'client backend'
       AND pid <> pg_backend_pid() AND xact_start IS NOT NULL`;
  return rows.map((row) => row.state);
}

/** The parsed log lines written since `from` that carry `event`. */
function logged(event: string, from = 0): Record<string, unknown>[] {
  return transcript
    .slice(from)
    .map((line) => logLineSchema.parse(JSON.parse(line)))
    .filter((line) => line.event === event);
}

const INFO = 30;
const WARN = 40;

describe('POST /auth/register', () => {
  it('creates the account and starts a session: 201, the current user and the cookie', async () => {
    const email = fakeEmail();
    const response = await api()
      .post('/auth/register')
      .set('Origin', PUBLIC_ORIGIN)
      .send({ name: NAME, email, password: PASSWORD });

    const user = expectUser(response, 201);
    expect(user).toEqual({
      id: user.id,
      name: NAME,
      email,
      emailVerified: false,
      hasPassword: true,
      googleLinked: false,
    });
    const token = sessionTokenOf(response);

    const me = await api().get('/me').set('Cookie', cookie(token));
    expect(expectUser(me, 200)).toEqual(user);
  });

  it('stores the trimmed name and the normalized email', async () => {
    const email = fakeEmail();
    const typed = `  ${email.toUpperCase()} `;
    secrets.push(email.toUpperCase());
    const response = await api()
      .post('/auth/register')
      .send({ name: `  ${NAME}  `, email: typed, password: PASSWORD });

    const user = expectUser(response, 201);
    expect(user.email).toBe(email);
    expect(user.name).toBe(NAME);
    const [row] = await db.prisma.$queryRaw<{ email: string; name: string }[]>`
      SELECT email::text AS email, name FROM users WHERE id = ${user.id}::uuid`;
    expect(row).toEqual({ email, name: NAME });
  });

  it('commits the user, the Argon2id hash, the token verifier, the email job and the session together', async () => {
    const before = await counts();
    const { userId, token } = await account();

    expect(await counts()).toEqual({
      users: before.users + 1,
      credentials: before.credentials + 1,
      tokens: before.tokens + 1,
      jobs: before.jobs + 1,
      sessions: before.sessions + 1,
    });

    const [user] = await db.prisma.$queryRaw<{ verified: boolean }[]>`
      SELECT email_verified_at IS NOT NULL AS verified FROM users WHERE id = ${userId}::uuid`;
    expect(user).toEqual({ verified: false });

    const [credential] = await db.prisma.$queryRaw<{ hash: string; requiresReset: boolean }[]>`
      SELECT password_hash AS hash, requires_reset AS "requiresReset"
        FROM password_credentials WHERE user_id = ${userId}::uuid`;
    expect(credential?.requiresReset).toBe(false);
    const hash = credential?.hash ?? '';
    expect(hash).toMatch(
      /^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/,
    );
    expect(hash).not.toContain(PASSWORD);
    expect(await passwords.verifyPassword(hash, PASSWORD)).toBe(true);
    expect(await passwords.verifyPassword(hash, WRONG_PASSWORD)).toBe(false);

    const tokens = await db.prisma.$queryRaw<
      {
        id: string;
        purpose: string;
        verifierBytes: number;
        consumed: boolean;
        lifetimeSeconds: number;
      }[]
    >`
      SELECT id, purpose::text AS purpose, octet_length(token_verifier) AS "verifierBytes",
             consumed_at IS NOT NULL AS consumed,
             extract(epoch FROM expires_at - created_at)::int AS "lifetimeSeconds"
        FROM auth_tokens WHERE user_id = ${userId}::uuid`;
    expect(tokens).toHaveLength(1);
    const authToken = tokens[0];
    expect(authToken).toMatchObject({
      purpose: 'EMAIL_VERIFICATION',
      verifierBytes: 32,
      consumed: false,
      lifetimeSeconds: 86_400,
    });

    const jobs = await db.prisma.$queryRaw<
      { type: string; status: string; payload: unknown; key: string; maxAttempts: number }[]
    >`
      SELECT type::text AS type, status::text AS status, payload, idempotency_key AS key,
             max_attempts AS "maxAttempts"
        FROM jobs WHERE payload ->> 'authTokenId' = ${authToken?.id ?? ''}`;
    expect(jobs).toEqual([
      {
        type: 'SEND_EMAIL',
        status: 'PENDING',
        payload: { authTokenId: authToken?.id },
        key: `send-email:${authToken?.id ?? ''}`,
        maxAttempts: 8,
      },
    ]);

    // The session row holds the verifier of the cookie's token, never the token.
    expect(await sessionState(token)).toEqual({ userId, revoked: false });
    const [session] = await db.prisma.$queryRaw<{ lifetimeSeconds: number }[]>`
      SELECT extract(epoch FROM expires_at - created_at)::int AS "lifetimeSeconds"
        FROM sessions WHERE token_verifier = ${verifierOf(token)}`;
    expect(session).toEqual({ lifetimeSeconds: 2_592_000 });
  });

  it('answers 400 with the path of every failed field and creates nothing', async () => {
    const before = await counts();
    const invalid = await api()
      .post('/auth/register')
      .send({ name: '   ', email: 'not-an-address', password: 'short', extra: 1 });
    expectFields(invalid, ['body.email', 'body.extra', 'body.name', 'body.password']);

    const missing = await api()
      .post('/auth/register')
      .send({ email: fakeEmail(), password: PASSWORD });
    expectFields(missing, ['body.name']);

    expectError(await api().post('/auth/register'), 'VALIDATION_ERROR', 400);
    expect(await counts()).toEqual(before);
  });

  it('answers 409 for an email that is already registered, also in another case', async () => {
    const { email } = await account();
    const before = await counts();

    for (const typed of [email, email.toUpperCase()]) {
      const response = await api()
        .post('/auth/register')
        .send({ name: 'Another Name', email: typed, password: PASSWORD });
      expectError(response, 'EMAIL_ALREADY_REGISTERED', 409);
      expect(errorEnvelopeSchema.parse(response.body).errors).toEqual([
        {
          code: 'EMAIL_ALREADY_REGISTERED',
          field: null,
          message: 'Email address already registered',
        },
      ]);
    }
    expect(await usersWithEmail(email)).toBe(1);
    expect(await counts()).toEqual(before);
  });

  it('answers 403 to a request from another origin and creates nothing', async () => {
    const email = fakeEmail();
    const response = await api()
      .post('/auth/register')
      .set('Origin', OTHER_ORIGIN)
      .send({ name: NAME, email, password: PASSWORD });
    expectError(response, 'FORBIDDEN', 403);
    expect(await usersWithEmail(email)).toBe(0);
  });

  it('leaves no user, credential, token, job or session when the transaction fails before COMMIT', async () => {
    const email = fakeEmail();
    const before = await counts();
    const start = transcript.length;
    let failed = 0;
    restoreHooks = setTransactionHooks({
      beforeCommit: (event) => {
        if (event.label !== 'auth.register') return;
        failed += 1;
        throw new Error('fake-failure-before-commit');
      },
    });

    const response = await api()
      .post('/auth/register')
      .send({ name: NAME, email, password: PASSWORD });

    expectError(response, 'INTERNAL_ERROR', 500);
    expect(failed).toBe(1);
    expect(await usersWithEmail(email)).toBe(0);
    expect(await counts()).toEqual(before);
    expect(logged('auth.register', start)).toEqual([]); // no OK line without a COMMIT

    // Nothing of the failed attempt is in the way of the next one.
    restoreHooks();
    restoreHooks = undefined;
    const retry = await api()
      .post('/auth/register')
      .send({ name: NAME, email, password: PASSWORD });
    expect(expectUser(retry, 201).email).toBe(email);
    expect(await usersWithEmail(email)).toBe(1);
  });

  it('registers one email once under concurrency: the second request waits for the first, then gets 409', async () => {
    const email = fakeEmail();
    secrets.push(email.toUpperCase());
    const before = await counts();
    barrier = installBarrier();
    const firstHolds = barrier.checkpoint('first registration before COMMIT', 'beforeCommit', {
      label: 'auth.register',
    });

    const first = api()
      .post('/auth/register')
      .send({ name: NAME, email, password: PASSWORD })
      .then((response) => response);
    await firstHolds.reached; // every row of the first registration is written, not committed
    const holderPid = await idleInTransactionPid();

    const second = api()
      .post('/auth/register')
      .send({ name: 'Second Name', email: email.toUpperCase(), password: PASSWORD })
      .then((response) => response);
    const waiterPid = await lockWaiterPid();
    const wait = await waitUntilBlocked(db.prisma, waiterPid);
    expect(waiterPid).not.toBe(holderPid);
    expect(wait.waitEventType).toBe('Lock');
    expect(wait.blockingPids).toEqual([holderPid]); // proof from PostgreSQL
    expect(await usersWithEmail(email)).toBe(0); // nothing is committed yet

    firstHolds.release();
    const [winner, loser] = await Promise.all([first, second]);

    const user = expectUser(winner, 201);
    expect(user.name).toBe(NAME);
    sessionTokenOf(winner);
    expectError(loser, 'EMAIL_ALREADY_REGISTERED', 409);
    expect(await usersWithEmail(email)).toBe(1);
    expect(await counts()).toEqual({
      users: before.users + 1,
      credentials: before.credentials + 1,
      tokens: before.tokens + 1,
      jobs: before.jobs + 1,
      sessions: before.sessions + 1,
    });
  });
});

describe('POST /auth/login', () => {
  it('signs in with the password: 200, the current user and a new session cookie', async () => {
    const { userId, email, token: registered } = await account();
    const response = await signIn(email).set('Origin', PUBLIC_ORIGIN);

    const user = expectUser(response, 200);
    expect(user).toEqual({
      id: userId,
      name: NAME,
      email,
      emailVerified: false,
      hasPassword: true,
      googleLinked: false,
    });
    const token = sessionTokenOf(response);
    expect(token).not.toBe(registered);
    expect(await sessionState(token)).toEqual({ userId, revoked: false });
    expect(expectUser(await api().get('/me').set('Cookie', cookie(token)), 200)).toEqual(user);
  });

  it('finds the account when the email is typed in another case with spaces around it', async () => {
    const { userId, email } = await account();
    secrets.push(email.toUpperCase());
    const response = await signIn(` ${email.toUpperCase()}  `);
    expect(expectUser(response, 200).id).toBe(userId);
    sessionTokenOf(response);
  });

  it('gives the same 401 for a wrong password, an unknown email and an account without a password', async () => {
    const withPassword = await account();
    const googleOnly = await googleOnlyUser();
    const before = await counts();

    const wrongPassword = await signIn(withPassword.email, WRONG_PASSWORD);
    const unknownEmail = await signIn(fakeEmail());
    const noPassword = await signIn(googleOnly.email);

    for (const response of [wrongPassword, unknownEmail, noPassword]) {
      expectError(response, 'INVALID_CREDENTIALS', 401);
      expect(response.body).toEqual(wrongPassword.body);
      expect(response.headers['content-type']).toBe(wrongPassword.headers['content-type']);
      expect(response.headers['content-length']).toBe(wrongPassword.headers['content-length']);
    }
    expect(errorEnvelopeSchema.parse(wrongPassword.body).errors).toEqual([
      { code: 'INVALID_CREDENTIALS', field: null, message: 'Invalid credentials' },
    ]);
    expect(await counts()).toEqual(before);
  });

  it('runs one verification per attempt: of the stored hash, or of the dummy hash when there is none', async () => {
    const withPassword = await account();
    const googleOnly = await googleOnlyUser();
    const [stored] = await db.prisma.$queryRaw<{ hash: string }[]>`
      SELECT password_hash AS hash FROM password_credentials
       WHERE user_id = ${withPassword.userId}::uuid`;
    if (stored === undefined) throw new Error('No credential row for this user.');
    const verify = jest.spyOn(passwords, 'verifyPassword'); // observes; the real function runs

    const signedIn = await signIn(withPassword.email);
    expectUser(signedIn, 200);
    sessionTokenOf(signedIn);
    expectError(await signIn(withPassword.email, WRONG_PASSWORD), 'INVALID_CREDENTIALS', 401);
    expectError(await signIn(fakeEmail()), 'INVALID_CREDENTIALS', 401);
    expectError(await signIn(googleOnly.email), 'INVALID_CREDENTIALS', 401);

    // The same work whether the account exists or not, so the answer's time tells nothing.
    expect(verify.mock.calls.map(([hash]) => hash)).toEqual([
      stored.hash,
      stored.hash,
      passwords.DUMMY_PASSWORD_HASH,
      passwords.DUMMY_PASSWORD_HASH,
    ]);
  });

  it('answers 500 for a stored hash that is not a valid hash, and starts no session', async () => {
    const { userId, email } = await account();
    const corrupt = 'fake-corrupt-password-hash';
    secrets.push(corrupt);
    await db.prisma.$executeRaw`
      UPDATE password_credentials SET password_hash = ${corrupt} WHERE user_id = ${userId}::uuid`;
    const start = transcript.length;

    // A corrupt row is a data error, not a wrong password.
    expectError(await signIn(email), 'INTERNAL_ERROR', 500);
    expect(await sessionsOf(userId)).toBe(1); // only the registration's session
    expect(logged('auth.login', start)).toEqual([]);
  });

  it('signs in an account whose address is longer than 64 characters', async () => {
    // Longer than any key the rate limiter accepts: the per-email limit never gets the address.
    const email = fakeEmail(`${'a'.repeat(60)}.example.test`);
    expect(email.length).toBeGreaterThan(64);
    const registered = await api()
      .post('/auth/register')
      .send({ name: NAME, email, password: PASSWORD });
    expectUser(registered, 201);
    sessionTokenOf(registered);

    const signedIn = await signIn(email);
    expect(expectUser(signedIn, 200).email).toBe(email);
    sessionTokenOf(signedIn);
    expectError(await signIn(email, WRONG_PASSWORD), 'INVALID_CREDENTIALS', 401);
  });

  it('answers 403 PASSWORD_RESET_REQUIRED only when the password is correct', async () => {
    const { userId, email } = await account();
    await db.prisma.$executeRaw`
      UPDATE password_credentials SET requires_reset = true WHERE user_id = ${userId}::uuid`;
    const start = transcript.length;

    expectError(await signIn(email, WRONG_PASSWORD), 'INVALID_CREDENTIALS', 401);
    expectError(await signIn(email), 'PASSWORD_RESET_REQUIRED', 403);

    expect(await sessionsOf(userId)).toBe(1); // only the registration's session
    expect(logged('auth.login', start)).toMatchObject([
      { level: WARN, outcome: 'INVALID_CREDENTIALS', userId },
      { level: WARN, outcome: 'PASSWORD_RESET_REQUIRED', userId },
    ]);
  });

  it('answers 400 with the path of every failed field', async () => {
    const response = await api()
      .post('/auth/login')
      .send({ email: 'not-an-address', password: '', extra: true });
    expectFields(response, ['body.email', 'body.extra', 'body.password']);
    expectFields(await api().post('/auth/login').send({ email: fakeEmail() }), ['body.password']);
  });

  it('answers 403 to a request from another origin and starts no session', async () => {
    const { userId, email } = await account();
    expectError(await signIn(email).set('Origin', OTHER_ORIGIN), 'FORBIDDEN', 403);
    expect(await sessionsOf(userId)).toBe(1);
  });

  it('revokes the session the request presented', async () => {
    const { userId, email, token: presented } = await account();
    const response = await signIn(email).set('Cookie', cookie(presented));

    expectUser(response, 200);
    const token = sessionTokenOf(response);
    expect(await sessionState(presented)).toEqual({ userId, revoked: true });
    expect(await sessionState(token)).toEqual({ userId, revoked: false });
    expectError(await api().get('/me').set('Cookie', cookie(presented)), 'UNAUTHENTICATED', 401);
    expectUser(await api().get('/me').set('Cookie', cookie(token)), 200);
  });

  it('revokes a presented session that belongs to another user', async () => {
    const other = await account();
    const { email } = await account();
    const response = await signIn(email).set('Cookie', cookie(other.token));

    expectUser(response, 200);
    sessionTokenOf(response);
    expect(await sessionState(other.token)).toEqual({ userId: other.userId, revoked: true });
  });

  it('keeps the presented session when the sign-in fails', async () => {
    const { userId, email, token } = await account();
    const response = await signIn(email, WRONG_PASSWORD).set('Cookie', cookie(token));

    expectError(response, 'INVALID_CREDENTIALS', 401);
    expect(await sessionState(token)).toEqual({ userId, revoked: false });
    expectUser(await api().get('/me').set('Cookie', cookie(token)), 200);
  });

  it('keeps the presented session, starts none and logs no OK when the transaction fails before COMMIT', async () => {
    const { userId, email, token } = await account();
    const start = transcript.length;
    let failed = 0;
    restoreHooks = setTransactionHooks({
      beforeCommit: (event) => {
        if (event.label !== 'auth.login') return;
        failed += 1;
        throw new Error('fake-failure-before-commit');
      },
    });

    const response = await signIn(email).set('Cookie', cookie(token));

    expectError(response, 'INTERNAL_ERROR', 500);
    expect(failed).toBe(1);
    // The revocation belongs to the sign-in's transaction, so it is rolled back with it.
    expect(await sessionState(token)).toEqual({ userId, revoked: false });
    expect(await sessionsOf(userId)).toBe(1);
    expect(logged('auth.login', start)).toEqual([]);
    expectUser(await api().get('/me').set('Cookie', cookie(token)), 200);
  });

  it('signs in and revokes nothing when the presented cookie is malformed, repeated, revoked or expired', async () => {
    const { userId, email, token: first } = await account();

    const malformed = await signIn(email).set('Cookie', `${COOKIE_NAME}=not-a-session-token`);
    expectUser(malformed, 200);
    const second = sessionTokenOf(malformed);

    // Two session cookies in one request name no session, so neither is revoked.
    const repeated = await signIn(email).set('Cookie', `${cookie(first)}; ${cookie(second)}`);
    expectUser(repeated, 200);
    const third = sessionTokenOf(repeated);
    expect(await sessionState(first)).toEqual({ userId, revoked: false });
    expect(await sessionState(second)).toEqual({ userId, revoked: false });

    const [revokedAt] = await db.prisma.$queryRaw<{ at: Date }[]>`
      UPDATE sessions SET revoked_at = now() - interval '1 hour'
       WHERE token_verifier = ${verifierOf(first)} RETURNING revoked_at AS at`;
    const revoked = await signIn(email).set('Cookie', cookie(first));
    expectUser(revoked, 200);
    sessionTokenOf(revoked);
    const [stillRevokedAt] = await db.prisma.$queryRaw<{ at: Date }[]>`
      SELECT revoked_at AS at FROM sessions WHERE token_verifier = ${verifierOf(first)}`;
    expect(stillRevokedAt).toEqual(revokedAt);

    await db.prisma.$executeRaw`
      UPDATE sessions SET expires_at = now() - interval '1 second'
       WHERE token_verifier = ${verifierOf(second)}`;
    const expired = await signIn(email).set('Cookie', cookie(second));
    expectUser(expired, 200);
    sessionTokenOf(expired);
    expect(await sessionState(second)).toEqual({ userId, revoked: false });
    expect(await sessionState(third)).toEqual({ userId, revoked: false });
  });

  it('holds the user row FOR SHARE until COMMIT: a FOR UPDATE on it waits for the sign-in', async () => {
    const { userId, email } = await account();
    barrier = installBarrier();
    const locked = barrier.checkpoint('sign-in locked the user row', 'afterLock', {
      label: 'auth.login',
      level: 'entity',
      table: 'users',
    });
    const signInHolds = barrier.checkpoint('sign-in before COMMIT', 'beforeCommit', {
      label: 'auth.login',
    });

    const pending = signIn(email).then((response) => response);
    expect(await locked.reached).toMatchObject({
      mode: 'SHARE',
      ids: [userId],
      lockedIds: [userId],
    });
    locked.release();
    await signInHolds.reached; // password verified and session written, not committed
    const holderPid = await idleInTransactionPid();

    const changePid = Promise.withResolvers<number>();
    const change = runInTransaction(
      db.prisma,
      async ({ tx, lockRows }) => {
        changePid.resolve(await backendPid(tx));
        return lockRows('entity', 'users', [userId], 'UPDATE');
      },
      { label: 'test.credential-change' },
    );
    const wait = await waitUntilBlocked(db.prisma, await changePid.promise);
    expect(wait.blockingPids).toEqual([holderPid]); // proof from PostgreSQL
    expect(await sessionsOf(userId)).toBe(1); // the new session is not committed yet

    signInHolds.release();
    const response = await pending;
    expectUser(response, 200);
    sessionTokenOf(response);
    expect(await change).toEqual([userId]);
    expect(await sessionsOf(userId)).toBe(2);
  });

  it.each([
    ['new password hash', 'INVALID_CREDENTIALS', 401],
    ['requiresReset', 'PASSWORD_RESET_REQUIRED', 403],
  ] as const)(
    'waits for a credential change that holds the user row, then answers for the %s it committed',
    async (written, code, status) => {
      const { userId, email } = await account();
      const newHash = await passwords.hashPassword(NEW_PASSWORD);
      const holderPid = Promise.withResolvers<number>();
      const release = Promise.withResolvers<undefined>();
      const change = runInTransaction(
        db.prisma,
        async ({ tx, lockRows }) => {
          await lockRows('entity', 'users', [userId], 'UPDATE');
          holderPid.resolve(await backendPid(tx));
          await release.promise;
          if (written === 'requiresReset') {
            await tx.$executeRaw`
              UPDATE password_credentials SET requires_reset = true
               WHERE user_id = ${userId}::uuid`;
          } else {
            await tx.$executeRaw`
              UPDATE password_credentials SET password_hash = ${newHash}
               WHERE user_id = ${userId}::uuid`;
          }
        },
        { label: 'test.credential-change' },
      );
      const holder = await holderPid.promise; // the user row is locked FOR UPDATE, not committed

      // The password that was correct when the request was sent.
      const pending = signIn(email).then((response) => response);
      const wait = await waitUntilBlocked(db.prisma, await lockWaiterPid());
      expect(wait.blockingPids).toEqual([holder]); // proof from PostgreSQL

      release.resolve(undefined);
      await change;
      // The credential was read after the lock: the sign-in answers for what the change committed.
      expectError(await pending, code, status);
      expect(await sessionsOf(userId)).toBe(1); // only the registration's session
    },
  );
});

describe('POST /auth/logout', () => {
  it('revokes the session and clears the cookie in one 204 answer; the old cookie then gets 401', async () => {
    const { userId, token } = await account();
    const response = await api()
      .post('/auth/logout')
      .set('Origin', PUBLIC_ORIGIN)
      .set('Cookie', cookie(token));

    expect(response.status).toBe(204);
    expect(response.text).toBe('');
    expect(response.get('Set-Cookie')).toEqual([CLEARED_COOKIE]);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(await sessionState(token)).toEqual({ userId, revoked: true });

    expectError(await api().get('/me').set('Cookie', cookie(token)), 'UNAUTHENTICATED', 401);
    expectError(
      await api().post('/auth/logout').set('Cookie', cookie(token)),
      'UNAUTHENTICATED',
      401,
    );
  });

  it("revokes only the request's session: another session of the user stays signed in", async () => {
    const { userId, token } = await account();
    const second = await createSession(db.prisma, { values: CONFIGURED_VALUES }, userId);
    secrets.push(second.token);

    const response = await api().post('/auth/logout').set('Cookie', cookie(token));

    expect(response.status).toBe(204);
    expect(await sessionState(token)).toEqual({ userId, revoked: true });
    expect(await sessionState(second.token)).toEqual({ userId, revoked: false });
    expectUser(await api().get('/me').set('Cookie', cookie(second.token)), 200);
  });

  it('answers 401 without a session', async () => {
    expectError(await api().post('/auth/logout'), 'UNAUTHENTICATED', 401);
  });

  it('answers 403 to a request from another origin and keeps the session', async () => {
    const { userId, token } = await account();
    const response = await api()
      .post('/auth/logout')
      .set('Origin', OTHER_ORIGIN)
      .set('Cookie', cookie(token));
    expectError(response, 'FORBIDDEN', 403);
    expect(await sessionState(token)).toEqual({ userId, revoked: false });
  });

  it('does not fail for a session that was revoked after the guard admitted it', async () => {
    const { userId, token } = await account();
    const [revoked] = await db.prisma.$queryRaw<{ id: string; at: Date }[]>`
      UPDATE sessions SET revoked_at = now() - interval '1 hour'
       WHERE token_verifier = ${verifierOf(token)} RETURNING id, revoked_at AS at`;
    if (revoked === undefined) throw new Error('No session row to revoke.');
    const start = transcript.length;

    // The handler's step on its own: the guard would refuse this session before it.
    await app.get(AccountsService).logout({ sessionId: revoked.id, userId, emailVerified: false });

    const [after] = await db.prisma.$queryRaw<{ at: Date }[]>`
      SELECT revoked_at AS at FROM sessions WHERE id = ${revoked.id}::uuid`;
    expect(after).toEqual({ at: revoked.at }); // the first revocation time is kept
    expect(logged('auth.logout', start)).toMatchObject([
      { level: INFO, outcome: 'ALREADY_REVOKED', userId },
    ]);
  });
});

describe('GET /me', () => {
  it('answers an unverified session, and shows the email as verified once it is', async () => {
    const { userId, email, token } = await account();
    const start = transcript.length;
    const unverified = expectUser(await api().get('/me').set('Cookie', cookie(token)), 200);
    expect(unverified).toEqual({
      id: userId,
      name: NAME,
      email,
      emailVerified: false,
      hasPassword: true,
      googleLinked: false,
    });

    await db.prisma.$executeRaw`
      UPDATE users SET email_verified_at = now() WHERE id = ${userId}::uuid`;
    const verified = expectUser(await api().get('/me').set('Cookie', cookie(token)), 200);
    expect(verified).toEqual({ ...unverified, emailVerified: true });

    // Reading the current user is not an account action: only the request lines are written.
    const events = transcript
      .slice(start)
      .map((line) => logLineSchema.parse(JSON.parse(line)).event);
    expect(events.filter((event) => event !== 'http.request')).toEqual([]);
  });

  it('shows an account with Google and without a password', async () => {
    const { userId, email } = await googleOnlyUser();
    const { token } = await createSession(db.prisma, { values: CONFIGURED_VALUES }, userId);
    secrets.push(token);

    const user = expectUser(await api().get('/me').set('Cookie', cookie(token)), 200);
    expect(user).toEqual({
      id: userId,
      name: NAME,
      email,
      emailVerified: false,
      hasPassword: false,
      googleLinked: true,
    });
  });

  it('answers 401 without a session', async () => {
    expectError(await api().get('/me'), 'UNAUTHENTICATED', 401);
  });

  it('lets an unverified session sign out', async () => {
    const { token } = await account();
    const response = await api().post('/auth/logout').set('Cookie', cookie(token));
    expect(response.status).toBe(204);
  });
});

describe('password work', () => {
  it('hashes and verifies with no transaction open, so the slow step holds no connection', async () => {
    const open: string[][] = [];
    const realHash = passwords.hashPassword;
    const realVerify = passwords.verifyPassword;
    jest.spyOn(passwords, 'hashPassword').mockImplementation(async (password) => {
      open.push(await openTransactions());
      return realHash(password);
    });
    jest.spyOn(passwords, 'verifyPassword').mockImplementation(async (stored, password) => {
      open.push(await openTransactions());
      return realVerify(stored, password);
    });

    const { email } = await account();
    const signedIn = await signIn(email);
    expectUser(signedIn, 200);
    sessionTokenOf(signedIn);
    expectError(await signIn(email, WRONG_PASSWORD), 'INVALID_CREDENTIALS', 401);
    expectError(await signIn(fakeEmail()), 'INVALID_CREDENTIALS', 401);

    // One hash and three verifications, each read from PostgreSQL while it ran.
    expect(open).toEqual([[], [], [], []]);
  });
});

describe('session lifetime', () => {
  it('takes Max-Age and the session row from the configured absolute expiry', async () => {
    secondApp = await startApp({
      ...CONFIGURED_VALUES,
      sessions: { idleExpirySeconds: 600, absoluteExpirySeconds: 1234 },
    });
    const target = secondApp.getHttpServer();
    const shortCookie =
      /^__Host-workaholyx-session=([A-Za-z0-9_-]{43}); Max-Age=1234; Path=\/; HttpOnly; Secure; SameSite=Lax$/;
    const email = fakeEmail();

    const registered = await api(target)
      .post('/auth/register')
      .send({ name: NAME, email, password: PASSWORD });
    const signedIn = await api(target).post('/auth/login').send({ email, password: PASSWORD });

    expectUser(registered, 201);
    expectUser(signedIn, 200);
    for (const response of [registered, signedIn]) {
      const token = sessionTokenOf(response, shortCookie);
      const [session] = await db.prisma.$queryRaw<{ lifetimeSeconds: number }[]>`
        SELECT extract(epoch FROM expires_at - created_at)::int AS "lifetimeSeconds"
          FROM sessions WHERE token_verifier = ${verifierOf(token)}`;
      expect(session).toEqual({ lifetimeSeconds: 1234 });
    }
  });
});

describe('rate limits', () => {
  /** The one refusal line since `from`: the limit's name and the wait, nothing else of the key. */
  function expectRefusalLogged(from: number, limit: { name: string; windowSeconds: number }): void {
    const lines = logged('rate_limit.refused', from);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: WARN,
      limit: limit.name,
      retryAfterSeconds: limit.windowSeconds,
    });
    expect(Object.keys(lines[0] ?? {}).sort()).toEqual(
      [
        'event',
        'level',
        'limit',
        'msg',
        'pid',
        'requestId',
        'retryAfterSeconds',
        'service',
        'time',
      ].sort(),
    );
  }

  it('limits registration per IP address, counted before the body is validated', async () => {
    const { limit, windowSeconds } = REGISTER_IP_LIMIT;
    for (let sent = 0; sent < limit; sent += 1) {
      expectError(await api().post('/auth/register').send({}), 'VALIDATION_ERROR', 400);
    }
    const email = fakeEmail();
    const body = { name: NAME, email, password: PASSWORD };
    const start = transcript.length;

    expectLimited(await api().post('/auth/register').send(body), windowSeconds);
    expect(await usersWithEmail(email)).toBe(0);
    expectRefusalLogged(start, REGISTER_IP_LIMIT);

    // One millisecond before the window ends it still refuses; at its end it allows again.
    clock += windowSeconds * 1000 - 1;
    expectLimited(await api().post('/auth/register').send(body), 1);
    clock += 1;
    expectUser(await api().post('/auth/register').send(body), 201);
  });

  it('limits sign-in per IP address, counted before the body is validated', async () => {
    const { limit, windowSeconds } = LOGIN_IP_LIMIT;
    for (let sent = 0; sent < limit; sent += 1) {
      expectError(await api().post('/auth/login').send({}), 'VALIDATION_ERROR', 400);
    }
    const start = transcript.length;

    expectLimited(await signIn(fakeEmail()), windowSeconds);
    expectRefusalLogged(start, LOGIN_IP_LIMIT);

    clock += windowSeconds * 1000 - 1;
    expectLimited(await signIn(fakeEmail()), 1);
    clock += 1;
    expectError(await signIn(fakeEmail()), 'INVALID_CREDENTIALS', 401);
  });

  it('limits sign-in per email address, whatever its case, and leaves other addresses alone', async () => {
    const { userId, email } = await account();
    secrets.push(email.toUpperCase());
    const { limit, windowSeconds } = LOGIN_EMAIL_LIMIT;
    for (let sent = 0; sent < limit; sent += 1) {
      const typed = sent % 2 === 0 ? email : email.toUpperCase();
      expectError(await signIn(typed, WRONG_PASSWORD), 'INVALID_CREDENTIALS', 401);
    }
    const start = transcript.length;

    // Refused before any work: the correct password does not get through either.
    expectLimited(await signIn(email), windowSeconds);
    expect(await sessionsOf(userId)).toBe(1);
    expectRefusalLogged(start, LOGIN_EMAIL_LIMIT);
    expect(logged('auth.login', start)).toEqual([]);

    expectError(await signIn(fakeEmail()), 'INVALID_CREDENTIALS', 401);

    clock += windowSeconds * 1000 - 1;
    expectLimited(await signIn(email), 1);
    clock += 1;
    const response = await signIn(email);
    expectUser(response, 200);
    sessionTokenOf(response);
  });

  it('counts an unknown email and successful sign-ins per email, and not a body that fails validation', async () => {
    const { limit, windowSeconds } = LOGIN_EMAIL_LIMIT;

    const unknown = fakeEmail();
    for (let sent = 0; sent < limit; sent += 1) {
      expectError(await signIn(unknown), 'INVALID_CREDENTIALS', 401);
    }
    expectLimited(await signIn(unknown), windowSeconds);

    // Each part starts in a new window, so the per-IP limit of sign-in stays out of the way.
    clock += windowSeconds * 1000;
    const { email } = await account();
    for (let sent = 0; sent < limit; sent += 1) {
      const response = await signIn(email);
      expectUser(response, 200);
      sessionTokenOf(response);
    }
    expectLimited(await signIn(email), windowSeconds);

    clock += windowSeconds * 1000;
    for (let sent = 0; sent < limit + 2; sent += 1) {
      expectFields(await api().post('/auth/login').send({ email, password: '' }), [
        'body.password',
      ]);
    }
    for (let sent = 0; sent < limit; sent += 1) {
      const response = await signIn(email);
      expectUser(response, 200);
      sessionTokenOf(response);
    }
  });
});

describe('logs', () => {
  it('writes one line per action with its event, an outcome code and the user ID', async () => {
    const start = transcript.length;
    const { userId, email } = await account();
    expectError(
      await api().post('/auth/register').send({ name: NAME, email, password: PASSWORD }),
      'EMAIL_ALREADY_REGISTERED',
      409,
    );
    expectError(await signIn(fakeEmail()), 'INVALID_CREDENTIALS', 401);
    expectError(await signIn(email, WRONG_PASSWORD), 'INVALID_CREDENTIALS', 401);
    const signedIn = await signIn(email);
    const token = sessionTokenOf(signedIn);
    expect((await api().post('/auth/logout').set('Cookie', cookie(token))).status).toBe(204);
    expectUser(signedIn, 200);

    const fields = (line: Record<string, unknown>) => ({
      level: line.level,
      outcome: line.outcome,
      userId: line.userId,
    });
    expect(logged('auth.register', start).map(fields)).toEqual([
      { level: INFO, outcome: 'OK', userId },
      { level: WARN, outcome: 'EMAIL_ALREADY_REGISTERED', userId: null },
    ]);
    expect(logged('auth.login', start).map(fields)).toEqual([
      { level: WARN, outcome: 'INVALID_CREDENTIALS', userId: null },
      { level: WARN, outcome: 'INVALID_CREDENTIALS', userId },
      { level: INFO, outcome: 'OK', userId },
    ]);
    expect(logged('auth.logout', start).map(fields)).toEqual([
      { level: INFO, outcome: 'OK', userId },
    ]);
    // Nothing but the fixed fields in an action's line.
    for (const event of ['auth.register', 'auth.login', 'auth.logout']) {
      for (const line of logged(event, start)) {
        expect(Object.keys(line).sort()).toEqual(
          [
            'event',
            'level',
            'msg',
            'outcome',
            'pid',
            'requestId',
            'service',
            'time',
            'userId',
          ].sort(),
        );
      }
    }
  });

  // Last in the file, so it reads the lines of every test above.
  it('holds no email address, password, session token or cookie in any line', () => {
    expect(transcript.length).toBeGreaterThan(100);
    expect(secrets.length).toBeGreaterThan(50);
    const lines = transcript.map((line) => line.toLowerCase());
    for (const secret of secrets) {
      const needle = secret.toLowerCase();
      expect(lines.filter((line) => line.includes(needle))).toEqual([]);
    }
    for (const fragment of ['@example.test', COOKIE_NAME.toLowerCase(), '$argon2id$']) {
      expect(lines.filter((line) => line.includes(fragment))).toEqual([]);
    }
  });
});
