// Shared setup of the account e2e specs: the real AppModule on this Jest worker's database with
// the production HTTP setup, a rate limiter on a clock the test moves, every log line captured,
// accounts made through the API, tokens derived from their rows, and the PostgreSQL views a
// concurrency test needs. Call setupAccountsApp() once at the top of a spec.
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ArgumentsHost, Type } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import {
  type CurrentUser,
  currentUserSchema,
  type DisputeRecordedResult,
  commentDisputeRecordedResultSchema,
  type CommentDisputeRecordedResult,
  disputeRecordedResultSchema,
  type ErrorCode,
  errorEnvelopeSchema,
  recordedEnvelopeSchema,
  successEnvelopeSchema,
} from '@workaholyx/contracts';
import type { JWTVerifyGetKey } from 'jose';
import request, { type Response } from 'supertest';
import { z } from 'zod';
import { AppModule } from '../../src/app.module';
import { AppConfig, parseEnvironment } from '../../src/common/config/config.module';
import {
  CONFIGURED_VALUES,
  type ConfiguredValues,
} from '../../src/common/config/configured-values';
import { type TransactionHooks, setTransactionHooks } from '../../src/common/database/transaction';
import { configureApp } from '../../src/common/http/configure-app';
import { HttpExceptionFilter } from '../../src/common/http/exception.filter';
import { RateLimiter } from '../../src/common/http/rate-limit';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { ApiLogger, createJsonLogger } from '../../src/common/logging/logger.module';
import { REQUEST_ID_HEADER } from '../../src/common/middleware/request-id.middleware';
import { deriveEmailedToken } from '../../src/common/tokens/emailed-tokens';
import type { EmailedAuthTokenPurpose } from '../../src/modules/identity/auth-tokens';
import { GOOGLE_KEY_SET } from '../../src/modules/identity/google-id-token';
import { createSession } from '../../src/modules/identity/sessions';
import { connectTestDatabase, type TestDatabase, workerKey } from '../integration/database';
import { type Barrier, installBarrier } from './barrier';
import {
  type GoogleClaimOverrides,
  fakeSubject,
  GOOGLE_CLIENT_ID,
  localGoogleKeySet,
  type SigningKey,
  signGoogleIdToken,
} from './google-id-tokens';

export const PUBLIC_ORIGIN = 'https://app.workaholyx.test';
export const OTHER_ORIGIN = 'https://attacker.example.test';
export const NAME = 'Test User';
// Obviously fake, and long enough for the password policy.
export const PASSWORD = 'fake-password-for-tests-0001';
export const WRONG_PASSWORD = 'fake-wrong-password-0002';
export const NEW_PASSWORD = 'fake-new-password-0003';
export const OTHER_PASSWORD = 'fake-other-password-0004';
export const INFO = 30;
export const WARN = 40;
const ERROR = 50;

const PEER = '127.0.0.1';
const COOKIE_NAME = '__Host-workaholyx-session';
const SET_COOKIE =
  /^__Host-workaholyx-session=([A-Za-z0-9_-]{43}); Max-Age=2592000; Path=\/; HttpOnly; Secure; SameSite=Lax$/;
const LONGEST_WINDOW_MS = 3_600_000;

const userEnvelope = successEnvelopeSchema(currentUserSchema);
const emptyEnvelope = successEnvelopeSchema(z.null());
const logLineSchema = z.looseObject({ event: z.string().optional() });

let db: TestDatabase;
let app: NestExpressApplication;
let config: AppConfig;
/** The limiter's clock, in milliseconds; a test moves it instead of waiting. */
let clock = 1_000;
let barrier: Barrier | undefined;
/** When set, the Google key set throws it, as an unreachable key endpoint does. */
let keySetFailure: Error | undefined;
let restoreHooks: (() => void) | undefined;
let restoreFilter: (() => void) | undefined;
const transcript: string[] = [];
/** Every value no log line may hold: email addresses, passwords, tokens. */
const secrets: string[] = [PASSWORD, WRONG_PASSWORD, NEW_PASSWORD, OTHER_PASSWORD];

/** The raw exception of each failed response, by response object, as class and code only. */
const failures = new WeakMap<object, Record<string, string | undefined>>();

const classOf = (value: unknown): string =>
  value instanceof Error ? value.constructor.name : typeof value;

/** A Prisma error's `code`, or a driver adapter cause's `kind`; never a message. */
function codeOf(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { code, kind } = value as { code?: unknown; kind?: unknown };
  if (typeof code === 'string') return code;
  return typeof kind === 'string' ? kind : undefined;
}

/**
 * Wraps the exception filter so every exception it answers, from a guard as much as from a route
 * handler, is recorded as class and code before the real filter runs. It is installed before the
 * application starts because Nest binds the filter's `catch` when it builds each route's context.
 * Returns the function that puts the real `catch` back.
 */
function recordFailures(): () => void {
  const realCatch = Object.getOwnPropertyDescriptor(HttpExceptionFilter.prototype, 'catch')
    ?.value as HttpExceptionFilter['catch'];
  HttpExceptionFilter.prototype.catch = function (
    this: HttpExceptionFilter,
    exception: unknown,
    host: ArgumentsHost,
  ): void {
    if (host.getType() === 'http') {
      const cause = exception instanceof Error ? exception.cause : undefined;
      failures.set(host.switchToHttp().getResponse<object>(), {
        class: classOf(exception),
        code: codeOf(exception),
        causeClass: cause === undefined ? undefined : classOf(cause),
        causeCode: codeOf(cause),
      });
    }
    realCatch.call(this, exception, host);
  };
  return () => {
    HttpExceptionFilter.prototype.catch = realCatch;
  };
}

/**
 * Registers the Jest hooks that start the application, reset the limits and clean up. The
 * Google routes exist only with `google: true`, which sets a fake client ID; in both cases the
 * key set is a local one and `.env` is ignored, so no test reaches Google. `imports` adds modules
 * that exist only in tests, such as the test command of operations-app.ts, beside AppModule.
 */
export function setupAccountsApp({
  google = false,
  imports = [],
  env = () => ({}),
  providers = [],
  values = CONFIGURED_VALUES,
}: {
  google?: boolean;
  imports?: readonly Type[];
  /** Environment variables over the test's own, read when the app starts (a stub's address). */
  env?: () => Record<string, string>;
  /** Providers replaced by a value, such as shorter storage time limits. */
  providers?: readonly { provide: unknown; useValue: unknown }[];
  /** The System Design §6.2 values, such as a short reauthorization interval. */
  values?: ConfiguredValues;
} = {}): void {
  beforeAll(async () => {
    db = await connectTestDatabase(`e2e_${workerKey()}`);
    const logger = new ApiLogger(
      createJsonLogger({ write: (line: string) => transcript.push(line) }),
    );
    config = new AppConfig(
      parseEnvironment({
        ...process.env,
        DATABASE_URL: db.url,
        PUBLIC_ORIGIN,
        GOOGLE_CLIENT_ID: google ? GOOGLE_CLIENT_ID : undefined,
        // One process: the specs that need Redis start API processes of their own.
        REDIS_URL: undefined,
        ...env(),
      }),
      values,
    );
    let builder = Test.createTestingModule({ imports: [AppModule, ...imports] });
    for (const { provide, useValue } of providers) {
      builder = builder.overrideProvider(provide).useValue(useValue);
    }
    const module = await builder
      .overrideProvider(AppConfig)
      .useValue(config)
      .overrideProvider(ApiLogger)
      .useValue(logger)
      .overrideProvider(RateLimiter)
      .useValue(new RateLimiter(() => clock))
      .overrideProvider(GOOGLE_KEY_SET)
      .useValue(await failableKeySet())
      .compile();
    restoreFilter = recordFailures();
    app = module.createNestApplication<NestExpressApplication>({ logger });
    configureApp(app, config);
    await app.listen(0, PEER);
    // A 500 carries a generic envelope and its log line names only the error type, so this prints
    // the running test, the class and code (never the message) of the exception the filter
    // answered, from a guard or a route handler, and the request's error lines. It asserts
    // nothing, and also prints for a test that expects the 500.
    app.getHttpServer().on('request', (_req: IncomingMessage, res: ServerResponse) => {
      res.on('finish', () => {
        if (res.statusCode < 500) return;
        const requestId = res.getHeader(REQUEST_ID_HEADER);
        const lines = transcript
          .map((line) => z.looseObject({ level: z.number() }).parse(JSON.parse(line)))
          .filter((line) => line.requestId === requestId && line.level >= ERROR);
        const failure = failures.get(res) ?? 'none recorded: the exception filter did not answer';
        console.error(
          [
            `HTTP ${String(res.statusCode)} in "${expect.getState().currentTestName ?? 'a hook'}", request ${String(requestId)}`,
            `exception: ${JSON.stringify(failure)}`,
            'error lines:',
            ...lines.map((line) => JSON.stringify(line)),
          ].join('\n'),
        );
      });
    });
  });

  // Every request comes from one address, so each test starts after every window has ended.
  beforeEach(() => {
    clock += LONGEST_WINDOW_MS + 1;
  });

  afterEach(() => {
    barrier?.restore();
    barrier = undefined;
    restoreHooks?.();
    restoreHooks = undefined;
    keySetFailure = undefined;
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await app.close();
    restoreFilter?.();
    restoreFilter = undefined;
    await db.disconnect();
  });
}

export const testDb = (): TestDatabase => db;

/** Closes the application now, for a test about shutdown; the spec's afterAll closes it again. */
export const closeApp = (): Promise<void> => app.close();

/** A barrier restored after the test. */
export function useBarrier(): Barrier {
  barrier = installBarrier();
  return barrier;
}

/** The local key set, unless a test asked for the key endpoint to fail. */
async function failableKeySet(): Promise<JWTVerifyGetKey> {
  const local = await localGoogleKeySet();
  return (header, token) => {
    if (keySetFailure !== undefined) return Promise.reject(keySetFailure);
    return local(header, token);
  };
}

/** Makes the Google key set throw `error` until the test ends; no request reaches Google. */
export function useFailingGoogleKeySet(error: Error): void {
  keySetFailure = error;
}

/** Transaction hooks removed after the test. */
export function useTransactionHooks(hooks: TransactionHooks): void {
  restoreHooks = setTransactionHooks(hooks);
}

/** The running application's rate limiter, so a test can fill a limit without sending requests. */
export const rateLimiter = (): RateLimiter => app.get(RateLimiter);

/** A provider of the running application, to read its state or call it directly. */
export const appGet = <T>(type: Type<T>): T => app.get(type);

/** The port the application listens on, for a test that writes a raw request to a socket. */
export const appPort = (): number => (app.getHttpServer().address() as AddressInfo).port;

export function api(): ReturnType<typeof request> {
  const { port } = app.getHttpServer().address() as AddressInfo;
  return request(`http://${PEER}:${String(port)}`);
}

/** A fresh fake address, recorded as a value no log line may hold; `padding` lengthens it. */
export function fakeEmail(padding = 0): string {
  const email = `user-${uuidv7()}${'x'.repeat(padding)}@example.test`;
  secrets.push(email);
  return email;
}

/** Records a value no log line may hold. */
export function recordSecret(value: string): string {
  secrets.push(value);
  return value;
}

/** A fresh fake Gmail address, recorded as a secret. */
export const gmailAddress = (): string => recordSecret(`user-${uuidv7()}@gmail.com`);

/** A signed Google ID token; the token and the subject and address it carries are secrets. */
export async function googleIdToken(
  claims: GoogleClaimOverrides = {},
  signWith: SigningKey = 'known',
): Promise<string> {
  const given = { sub: fakeSubject(), ...claims };
  for (const claim of [given.sub, given.email, given.nonce]) {
    if (claim !== undefined) recordSecret(claim);
  }
  return recordSecret(await signGoogleIdToken(given, signWith));
}

export const cookie = (token: string): string => `${COOKIE_NAME}=${token}`;

/** The session token of the one Set-Cookie header, after checking every attribute. */
export function sessionTokenOf(response: Response): string {
  const cookies = response.get('Set-Cookie') ?? [];
  expect(cookies).toHaveLength(1);
  const token = SET_COOKIE.exec(cookies[0] ?? '')?.[1];
  if (token === undefined) throw new Error('The Set-Cookie header is not the session cookie.');
  secrets.push(token);
  return token;
}

export function expectUser(response: Response, status: 200 | 201): CurrentUser {
  expect(response.status).toBe(status);
  const body = userEnvelope.parse(response.body);
  expect(body).toMatchObject({ errors: null, code: 'OK', status });
  return body.data;
}

/** 204 with no body, or 202 with the envelope and no data; never a cookie. */
export function expectDone(response: Response, status: 202 | 204): void {
  expect(response.status).toBe(status);
  if (status === 204) {
    expect(response.text).toBe('');
  } else {
    expect(emptyEnvelope.parse(response.body)).toEqual({
      data: null,
      errors: null,
      code: 'OK',
      status,
    });
  }
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.get('Set-Cookie')).toBeUndefined();
}

export function expectError(response: Response, code: ErrorCode, status: number): void {
  expect(response.status).toBe(status);
  const body = errorEnvelopeSchema.parse(response.body);
  expect(body).toMatchObject({ data: null, code, status });
  expect(response.get('Set-Cookie')).toBeUndefined();
}

/**
 * A command that conflicted with a change that can still be disputed and became an objection:
 * 200 with code DISPUTE_RECORDED (System Design §4.8.2 step 4). Returns the IDs it answers.
 */
export function expectRecorded(response: Response): DisputeRecordedResult {
  expect(response.status).toBe(200);
  const parsed = recordedEnvelopeSchema(disputeRecordedResultSchema).parse(response.body);
  expect(parsed).toMatchObject({ errors: null, code: 'DISPUTE_RECORDED', status: 200 });
  return parsed.data;
}

/** As `expectRecorded`, for a comment edit or delete: the comment's IDs, the case and the objection. */
export function expectCommentRecorded(response: Response): CommentDisputeRecordedResult {
  expect(response.status).toBe(200);
  const parsed = recordedEnvelopeSchema(commentDisputeRecordedResultSchema).parse(response.body);
  expect(parsed).toMatchObject({ errors: null, code: 'DISPUTE_RECORDED', status: 200 });
  return parsed.data;
}

export function expectFields(response: Response, fields: string[]): void {
  expectError(response, 'VALIDATION_ERROR', 400);
  const body = errorEnvelopeSchema.parse(response.body);
  expect(body.errors.every((item) => item.code === 'VALIDATION_ERROR')).toBe(true);
  expect(body.errors.map((item) => item.field).sort()).toEqual(fields);
}

export function expectLimited(response: Response, waitSeconds: number): void {
  expectError(response, 'RATE_LIMITED', 429);
  expect(response.headers['retry-after']).toBe(String(waitSeconds));
}

export interface Account {
  readonly userId: string;
  readonly email: string;
  /** The session token of the registration. */
  readonly token: string;
}

/** Registers a fresh account through the API; its email is not verified. */
export async function account(email: string = fakeEmail()): Promise<Account> {
  const response = await api()
    .post('/auth/register')
    .send({ name: NAME, email, password: PASSWORD });
  const user = expectUser(response, 201);
  return { userId: user.id, email, token: sessionTokenOf(response) };
}

/** Marks the email verified directly, for a test about another route. */
export async function markVerified(userId: string): Promise<void> {
  await db.prisma.$executeRaw`
    UPDATE users SET email_verified_at = now(), updated_at = now() WHERE id = ${userId}::uuid`;
}

/** A registered account whose email is verified. */
export async function verifiedAccount(): Promise<Account> {
  const created = await account();
  await markVerified(created.userId);
  return created;
}

export function signIn(email: string, password: string = PASSWORD): request.Test {
  return api().post('/auth/login').send({ email, password });
}

/** Signs in and returns the new session token. */
export async function newSession(email: string, password: string = PASSWORD): Promise<string> {
  const response = await signIn(email, password);
  expectUser(response, 200);
  return sessionTokenOf(response);
}

/** A user with a verified email, a linked Google account and no password credential. */
export async function googleOnlyUser(): Promise<Account> {
  const userId = uuidv7();
  const email = fakeEmail();
  await db.prisma.$executeRaw`
    INSERT INTO users (id, email, name, email_verified_at, updated_at)
    VALUES (${userId}::uuid, ${email}, ${NAME}, now(), now())`;
  await db.prisma.$executeRaw`
    INSERT INTO google_identities (id, user_id, provider_subject)
    VALUES (${uuidv7()}::uuid, ${userId}::uuid, ${`fake-google-subject-${userId}`})`;
  const { token } = await createSession(db.prisma, config, userId);
  secrets.push(token);
  return { userId, email, token };
}

/** One more session of `userId`, made directly; its token is recorded as a secret. */
export async function extraSession(userId: string): Promise<string> {
  const { token } = await createSession(db.prisma, config, userId);
  secrets.push(token);
  return token;
}

export interface JobRow {
  readonly payload: unknown;
  readonly idempotencyKey: string;
  readonly maxAttempts: number;
  readonly lifetimeSeconds: number;
}

/** The SEND_EMAIL jobs of `userId`'s tokens of `purpose`, with each token's lifetime. */
export async function emailJobsOf(
  userId: string,
  purpose: EmailedAuthTokenPurpose,
): Promise<JobRow[]> {
  return db.prisma.$queryRaw<JobRow[]>`
    SELECT j.payload, j.idempotency_key AS "idempotencyKey", j.max_attempts AS "maxAttempts",
           extract(epoch FROM t.expires_at - t.created_at)::int AS "lifetimeSeconds"
      FROM jobs j JOIN auth_tokens t ON t.id = (j.payload ->> 'authTokenId')::uuid
     WHERE j.type = 'SEND_EMAIL' AND t.user_id = ${userId}::uuid
       AND t.purpose = ${purpose}::auth_token_purpose
     ORDER BY t.id`;
}

export interface TokenRow {
  readonly id: string;
  readonly token: string;
}

/** The tokens of `userId` for `purpose`, oldest first, each derived from its row. */
export async function tokensOf(
  userId: string,
  purpose: EmailedAuthTokenPurpose,
): Promise<TokenRow[]> {
  const rows = await db.prisma.$queryRaw<{ id: string; version: number }[]>`
    SELECT id, token_key_version AS version FROM auth_tokens
     WHERE user_id = ${userId}::uuid AND purpose = ${purpose}::auth_token_purpose
     ORDER BY id`;
  return rows.map((row) => {
    const token = deriveEmailedToken(config.env.emailedTokenKeys, row.version, purpose, row.id);
    secrets.push(token);
    return { id: row.id, token };
  });
}

/** The newest token of `userId` for `purpose`. */
export async function latestToken(
  userId: string,
  purpose: EmailedAuthTokenPurpose,
): Promise<string> {
  const rows = await tokensOf(userId, purpose);
  const last = rows.at(-1);
  if (last === undefined) throw new Error('The user has no token for this purpose.');
  return last.token;
}

/** A well-formed token that matches no row. */
export function unknownToken(): string {
  const token = createHash('sha256').update(uuidv7()).digest('base64url');
  secrets.push(token);
  return token;
}

export async function expireToken(token: string): Promise<void> {
  await db.prisma.$executeRaw`
    UPDATE auth_tokens SET expires_at = now() - interval '1 second'
     WHERE token_verifier = ${verifierOf(token)}`;
}

export const verifierOf = (token: string): Buffer =>
  createHash('sha256').update(token, 'utf8').digest();

/** Whether the session of `token` is revoked, read from the committed rows. */
export async function isRevoked(token: string): Promise<boolean> {
  const [row] = await db.prisma.$queryRaw<{ revoked: boolean }[]>`
    SELECT revoked_at IS NOT NULL AS revoked FROM sessions WHERE token_verifier = ${verifierOf(token)}`;
  if (row === undefined) throw new Error('No session row for this token.');
  return row.revoked;
}

/** The number of unrevoked sessions of `userId`. */
export async function liveSessions(userId: string): Promise<number> {
  const [row] = await db.prisma.$queryRaw<{ count: number }[]>`
    SELECT count(*)::int AS count FROM sessions
     WHERE user_id = ${userId}::uuid AND revoked_at IS NULL`;
  return row?.count ?? -1;
}

export interface AccountState {
  readonly credential: CredentialRow | undefined;
  readonly liveSessions: number;
  readonly verifiedAt: Date | null;
  readonly updatedAt: Date;
}

/** Everything a credential or verification route could write for `userId`. */
export async function accountState(userId: string): Promise<AccountState> {
  const [row] = await db.prisma.$queryRaw<{ verifiedAt: Date | null; updatedAt: Date }[]>`
    SELECT email_verified_at AS "verifiedAt", updated_at AS "updatedAt"
      FROM users WHERE id = ${userId}::uuid`;
  if (row === undefined) throw new Error('No user row.');
  return {
    credential: await credentialOf(userId),
    liveSessions: await liveSessions(userId),
    ...row,
  };
}

/** A second account with two live sessions, which no request of the test may change. */
export async function bystander(): Promise<{ userId: string; before: AccountState }> {
  const { userId, email } = await account();
  await newSession(email);
  return { userId, before: await accountState(userId) };
}

export interface CredentialRow {
  readonly passwordHash: string;
  readonly requiresReset: boolean;
}

export async function credentialOf(userId: string): Promise<CredentialRow | undefined> {
  const [row] = await db.prisma.$queryRaw<CredentialRow[]>`
    SELECT password_hash AS "passwordHash", requires_reset AS "requiresReset"
      FROM password_credentials WHERE user_id = ${userId}::uuid`;
  return row;
}

/** The one backend of this worker's database whose transaction is open and idle. */
export async function idleInTransactionPid(): Promise<number> {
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
export async function lockWaiterPid(): Promise<number> {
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
export async function openTransactions(): Promise<string[]> {
  const rows = await db.prisma.$queryRaw<{ state: string }[]>`
    SELECT state FROM pg_stat_activity
     WHERE datname = current_database() AND backend_type = 'client backend'
       AND pid <> pg_backend_pid() AND xact_start IS NOT NULL`;
  return rows.map((row) => row.state);
}

/** The number of log lines written so far; pass it to logged() to read only later lines. */
export const logMark = (): number => transcript.length;

/** The raw log lines written since `from`, for a line that carries no event. */
export const linesSince = (from: number): string[] => transcript.slice(from);

/** The parsed log lines written since `from` that carry `event`. */
export function logged(event: string, from = 0): Record<string, unknown>[] {
  return transcript
    .slice(from)
    .map((line) => logLineSchema.parse(JSON.parse(line)))
    .filter((line) => line.event === event);
}

/** No captured line holds an email address, a password, a token or a cookie value. */
export function expectNoSecretLogged(): void {
  expect(transcript.length).toBeGreaterThan(50);
  expect(secrets.length).toBeGreaterThan(20);
  const lines = transcript.map((line) => line.toLowerCase());
  for (const secret of secrets) {
    const needle = secret.toLowerCase();
    expect(lines.filter((line) => line.includes(needle))).toEqual([]);
  }
  const fragments = ['@example.test', COOKIE_NAME.toLowerCase(), '$argon2id$', '#token='];
  for (const fragment of fragments) {
    expect(lines.filter((line) => line.includes(fragment))).toEqual([]);
  }
}

/** The level, outcome and user ID of each line of `event` since `from`. */
export function outcomes(event: string, from: number): Record<string, unknown>[] {
  return logged(event, from).map((line) => {
    expect(Object.keys(line).sort()).toEqual(
      ['event', 'level', 'msg', 'outcome', 'pid', 'requestId', 'service', 'time', 'userId'].sort(),
    );
    return { level: line.level, outcome: line.outcome, userId: line.userId };
  });
}
