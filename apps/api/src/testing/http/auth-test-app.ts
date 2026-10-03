// Test-only: the real HTTP app (AppModule) on the current Jest worker's
// database, with captured logs at debug level and the capturing security-event
// publisher, plus a small fetch client that keeps the session cookie the way a
// browser would, with the allowed Origin and the session's CSRF token (B1.9).
// For the B1.6–B1.11 integration tests.
import type { INestApplication, Type } from '@nestjs/common';
import { Test, type TestingModuleBuilder } from '@nestjs/testing';
import { CSRF_HEADER } from '@workaholyx/contracts';

import { AppModule } from '../../app.module.js';
import { SESSION_COOKIE_NAME } from '../../auth/session-cookie.js';
import { ENVIRONMENT } from '../../config/config.module.js';
import type { Environment } from '../../config/environment.js';
import type { PrismaClient } from '../../database/prisma-client.js';
import { configureHttpApp } from '../../http/configure-http-app.js';
import type { PasswordHasher } from '../../identity/password-hasher.js';
import { LOG_DESTINATION } from '../../logging/logging.module.js';
import { SecurityEventPublisher } from '../../security-events/security-event-publisher.js';
import { TEST_ALLOWED_ORIGIN, testEnvironment } from '../environment.js';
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
  /** Test-only modules served next to AppModule. */
  readonly imports?: readonly Type[];
  /** Changes to the test environment, for example trusted proxy addresses. */
  readonly environment?: Partial<Environment>;
}

export async function startAuthApp(options: StartAuthAppOptions = {}): Promise<AuthTestApp> {
  const capture = new LogCapture();
  const publisher = new CapturingSecurityEventPublisher();
  let builder = Test.createTestingModule({ imports: [AppModule, ...(options.imports ?? [])] })
    .overrideProvider(ENVIRONMENT)
    .useValue(
      testEnvironment({
        databaseUrl: withDatabase(workerDatabaseName()),
        logLevel: 'debug',
        ...options.environment,
      }),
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

interface RouterLayer {
  route?: { path: string; methods: Record<string, boolean> };
}

/**
 * Nest's catch-all that answers 404 for every method; it is not an
 * application route (ERR-018).
 */
const NOT_FOUND_HANDLER_PATH = '{/*splat}';

/**
 * `METHOD /path` for every application route in the Express router, so a
 * test that must cover every route also covers one added later.
 */
export function registeredRoutes(app: INestApplication): string[] {
  const express = app.getHttpAdapter().getInstance() as { router: { stack: RouterLayer[] } };
  const routes: string[] = [];
  for (const layer of express.router.stack) {
    if (layer.route === undefined || layer.route.path === NOT_FOUND_HANDLER_PATH) continue;
    for (const [method, enabled] of Object.entries(layer.route.methods)) {
      if (enabled && method !== '_all') routes.push(`${method.toUpperCase()} ${layer.route.path}`);
    }
  }
  return routes.sort();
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

/**
 * CSRF tokens the API returned (login, `GET /me`, password change), by the
 * session cookie they belong to, so `call` can send the token the way the web
 * app will (B1.9) without every test threading it through.
 */
const csrfTokensByCookie = new Map<string, string>();

/** The CSRF token last returned for the session `cookie`, if any. */
export function knownCsrfToken(cookie: string): string | undefined {
  return csrfTokensByCookie.get(cookie);
}

export type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';

export interface CallOptions {
  body?: unknown;
  /** Sent as the session cookie. */
  cookie?: string;
  /**
   * The `Origin` header: the test environment's allowed origin by default, as
   * a browser on the web app sends it; `null` sends none.
   */
  origin?: string | null;
  /**
   * The `X-CSRF-Token` header: by default the token last returned for `cookie`
   * (none when unknown or without a cookie); `null` sends none.
   */
  csrfToken?: string | null;
  /** Further request headers. */
  headers?: Record<string, string>;
}

/** One request, sent the way the web app sends it unless the options say otherwise. */
export async function call(
  baseUrl: string,
  method: HttpMethod,
  path: string,
  options: CallOptions = {},
): Promise<HttpResult> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.cookie !== undefined) headers.cookie = `${SESSION_COOKIE_NAME}=${options.cookie}`;
  const origin = options.origin === undefined ? TEST_ALLOWED_ORIGIN : options.origin;
  if (origin !== null) headers.origin = origin;
  const csrfToken =
    options.csrfToken === undefined
      ? options.cookie === undefined
        ? undefined
        : csrfTokensByCookie.get(options.cookie)
      : (options.csrfToken ?? undefined);
  if (csrfToken !== undefined) headers[CSRF_HEADER] = csrfToken;
  Object.assign(headers, options.headers);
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
  const body = text === '' ? undefined : (JSON.parse(text) as unknown);
  rememberCsrfToken(sessionCookie ?? options.cookie, body);
  return {
    status: response.status,
    body,
    text,
    headers: response.headers,
    sessionCookie,
    setCookie,
  };
}

function rememberCsrfToken(cookie: string | undefined, body: unknown): void {
  if (cookie === undefined || cookie === '' || typeof body !== 'object' || body === null) return;
  const token = (body as { csrfToken?: unknown }).csrfToken;
  if (typeof token === 'string') csrfTokensByCookie.set(cookie, token);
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
