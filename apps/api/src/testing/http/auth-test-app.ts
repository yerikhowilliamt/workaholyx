// Test-only: the real HTTP app (AppModule) on the current Jest worker's
// database, with captured logs at debug level and the capturing security-event
// publisher, plus a small fetch client that keeps the session cookie the way a
// browser would. For the B1.6–B1.8 integration tests.
import type { INestApplication } from '@nestjs/common';
import { Test, type TestingModuleBuilder } from '@nestjs/testing';

import { AppModule } from '../../app.module.js';
import { SESSION_COOKIE_NAME } from '../../auth/session-cookie.js';
import { ENVIRONMENT } from '../../config/config.module.js';
import type { PrismaClient } from '../../database/prisma-client.js';
import { configureHttpApp } from '../../http/configure-http-app.js';
import type { PasswordHasher } from '../../identity/password-hasher.js';
import { LOG_DESTINATION } from '../../logging/logging.module.js';
import { SecurityEventPublisher } from '../../security-events/security-event-publisher.js';
import { testEnvironment } from '../environment.js';
import { withDatabase, workerDatabaseName } from '../integration/database.js';
import { createPasswordCredential, createUser } from '../integration/identity-factories.js';
import { LogCapture } from '../logging/log-capture.js';
import { CapturingSecurityEventPublisher } from '../security-events/capturing-security-event-publisher.js';

export interface AuthTestApp {
  readonly app: INestApplication;
  readonly baseUrl: string;
  readonly capture: LogCapture;
  readonly publisher: CapturingSecurityEventPublisher;
  close(): Promise<void>;
}

export interface StartAuthAppOptions {
  /** Further provider overrides, for example a recording PasswordHasher. */
  readonly customize?: (builder: TestingModuleBuilder) => TestingModuleBuilder;
}

export async function startAuthApp(options: StartAuthAppOptions = {}): Promise<AuthTestApp> {
  const capture = new LogCapture();
  const publisher = new CapturingSecurityEventPublisher();
  let builder = Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(ENVIRONMENT)
    .useValue(
      testEnvironment({ databaseUrl: withDatabase(workerDatabaseName()), logLevel: 'debug' }),
    )
    .overrideProvider(LOG_DESTINATION)
    .useValue(capture)
    .overrideProvider(SecurityEventPublisher)
    .useValue(publisher);
  if (options.customize !== undefined) builder = options.customize(builder);
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication({ bufferLogs: true });
  configureHttpApp(app);
  await app.listen(0, '127.0.0.1');
  const baseUrl = await app.getUrl();
  return { app, baseUrl, capture, publisher, close: () => app.close() };
}

export interface HttpResult {
  readonly status: number;
  readonly body: unknown;
  /** The raw response text, for "this value never appears" assertions. */
  readonly text: string;
  readonly headers: Headers;
  /** The session cookie's new value: a string when set, `''` when cleared, `undefined` when untouched. */
  readonly sessionCookie: string | undefined;
  /** The full Set-Cookie header for the session cookie, if any. */
  readonly setCookie: string | undefined;
}

/** One request; `cookie` is sent as the session cookie. */
export async function call(
  baseUrl: string,
  method: 'GET' | 'POST',
  path: string,
  options: { body?: unknown; cookie?: string } = {},
): Promise<HttpResult> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.cookie !== undefined) headers.cookie = `${SESSION_COOKIE_NAME}=${options.cookie}`;
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await response.text();
  const setCookie = response.headers
    .getSetCookie()
    .find((line) => line.startsWith(`${SESSION_COOKIE_NAME}=`));
  const sessionCookie =
    setCookie === undefined
      ? undefined
      : decodeURIComponent(setCookie.slice(SESSION_COOKIE_NAME.length + 1).split(';')[0] ?? '');
  return {
    status: response.status,
    body: text === '' ? undefined : (JSON.parse(text) as unknown),
    text,
    headers: response.headers,
    sessionCookie,
    setCookie,
  };
}

/** A strong test password (15+ code points); obviously fake. */
export const TEST_PASSWORD = 'correct horse battery staple fake';

export interface IdentityCounts {
  users: number;
  credentials: number;
  tokens: number;
  sessions: number;
  jobs: number;
}

/** Row counts of every table registration and sign-in write. */
export async function identityCounts(db: {
  $queryRaw: PrismaClient['$queryRaw'];
}): Promise<IdentityCounts> {
  const rows = await db.$queryRaw<IdentityCounts[]>`
    SELECT (SELECT count(*) FROM users)::int AS users,
           (SELECT count(*) FROM password_credentials)::int AS credentials,
           (SELECT count(*) FROM auth_tokens)::int AS tokens,
           (SELECT count(*) FROM sessions)::int AS sessions,
           (SELECT count(*) FROM jobs)::int AS jobs`;
  const row = rows[0];
  if (row === undefined) throw new Error('count query returned no row');
  return row;
}

export interface TestAccount {
  readonly userId: string;
  readonly email: string;
  readonly name: string;
}

/** A user with a real password hash of `password`; verified unless told otherwise. */
export async function createPasswordAccount(
  db: PrismaClient,
  hasher: PasswordHasher,
  options: {
    email?: string;
    name?: string;
    password?: string;
    verified?: boolean;
    requiresReset?: boolean;
    passwordHash?: string;
  } = {},
): Promise<TestAccount> {
  const user = await createUser(db, {
    ...(options.email === undefined ? {} : { email: options.email }),
    name: options.name ?? 'Test User',
    emailVerifiedAt: options.verified === false ? null : new Date(),
  });
  await createPasswordCredential(db, {
    userId: user.id,
    passwordHash: options.passwordHash ?? (await hasher.hash(options.password ?? TEST_PASSWORD)),
    requiresReset: options.requiresReset ?? false,
  });
  return { userId: user.id, email: user.email, name: user.name };
}

/** Signs in through the API and returns the new cookie secret. */
export async function signIn(
  baseUrl: string,
  account: { email: string },
  password: string = TEST_PASSWORD,
): Promise<string> {
  const response = await call(baseUrl, 'POST', '/auth/login', {
    body: { email: account.email, password },
  });
  if (response.status !== 200 || response.sessionCookie === undefined) {
    throw new Error(`sign-in failed with ${String(response.status)}`);
  }
  return response.sessionCookie;
}
