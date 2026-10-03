// B1.9 origin allow-list and CSRF token over real HTTP on real PostgreSQL
// (System Design §8.1). State-changing requests are refused with the error
// envelope when the origin is missing, `null` or not allowed, and, on routes
// that act on the session, when the CSRF token is missing, wrong or another
// session's; a refused request never reaches its handler (the session it would
// have ended stays valid). Safe methods and the session-less login are
// subject to less, as the micro-task lists.
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';

import type { PrismaClient } from '../database/prisma-client.js';
import { PasswordHasher } from '../identity/password-hasher.js';
import { testTokenKeys } from '../testing/environment.js';
import {
  type AuthTestApp,
  call,
  type CallOptions,
  createPasswordAccount,
  type HttpResult,
  knownCsrfToken,
  registeredRoutes,
  signIn,
  startAuthApp,
  TEST_PASSWORD,
} from '../testing/http/auth-test-app.js';
import { createWorkerClient } from '../testing/integration/database.js';
import { deriveCsrfToken } from './csrf-token.js';

const FOREIGN_ORIGIN = 'https://evil.example.test';
const APP_PAGE = 'https://app.workaholyx.test/boards/123';

let db: PrismaClient;
let auth: AuthTestApp;
let hasher: PasswordHasher;

beforeAll(async () => {
  db = createWorkerClient();
  auth = await startAuthApp();
  hasher = auth.app.get(PasswordHasher);
});

afterEach(() => {
  auth.capture.clear();
});

afterAll(async () => {
  await auth.close();
  await db.$disconnect();
});

async function signedIn(): Promise<{ cookie: string; csrfToken: string; userId: string }> {
  const account = await createPasswordAccount(db, hasher);
  const cookie = await signIn(auth.baseUrl, account);
  const csrfToken = knownCsrfToken(cookie);
  if (csrfToken === undefined) throw new Error('login returned no CSRF token');
  return { cookie, csrfToken, userId: account.userId };
}

function logout(cookie: string | undefined, options: CallOptions = {}): Promise<HttpResult> {
  return call(auth.baseUrl, 'POST', '/auth/logout', {
    ...(cookie === undefined ? {} : { cookie }),
    ...options,
  });
}

/** The same token with its last character changed: right form, wrong value. */
function flipLastCharacter(token: string): string {
  return `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;
}

async function stillSignedIn(cookie: string): Promise<boolean> {
  return (await call(auth.baseUrl, 'GET', '/me', { cookie })).status === 200;
}

function expectRefused(response: HttpResult, code: 'ORIGIN_NOT_ALLOWED' | 'CSRF_TOKEN_INVALID') {
  expect(response.status).toBe(403);
  expect(response.body).toEqual({
    code,
    message:
      code === 'ORIGIN_NOT_ALLOWED'
        ? 'The request did not come from an allowed origin.'
        : 'The request does not carry a valid CSRF token.',
    details: [],
    requestId: expect.any(String),
  });
}

describe('the origin check on state-changing requests', () => {
  it.each([
    ['missing', { origin: null }],
    ['not allowed', { origin: FOREIGN_ORIGIN }],
    ['null', { origin: 'null' }],
    [
      'missing, with a foreign Referer',
      { origin: null, headers: { referer: `${FOREIGN_ORIGIN}/` } },
    ],
  ] satisfies [string, CallOptions][])(
    'refuses a signed-in request whose origin is %s, without reaching the handler',
    async (_name, options) => {
      const session = await signedIn();
      expectRefused(await logout(session.cookie, options), 'ORIGIN_NOT_ALLOWED');
      expect(await stillSignedIn(session.cookie)).toBe(true);
    },
  );

  it('accepts a request without Origin whose Referer is a page of an allowed origin', async () => {
    const session = await signedIn();
    const response = await logout(session.cookie, { origin: null, headers: { referer: APP_PAGE } });
    expect(response.status).toBe(204);
    expect(await stillSignedIn(session.cookie)).toBe(false);
  });

  it('checks the origin before authentication: a cross-origin request learns nothing about the session', async () => {
    expectRefused(await logout(undefined, { origin: FOREIGN_ORIGIN }), 'ORIGIN_NOT_ALLOWED');
    const sameOrigin = await logout(undefined);
    expect(sameOrigin.status).toBe(401);
    expect(sameOrigin.body).toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('applies to every state-changing route of the app, public or not', async () => {
    const changing = registeredRoutes(auth.app).filter(
      (route) => !/^(GET|HEAD|OPTIONS) /.test(route),
    );
    expect(changing).toEqual(expect.arrayContaining(['POST /auth/login', 'POST /auth/logout']));
    for (const route of changing) {
      const [method, path] = route.split(' ') as ['POST', string];
      expect(path).not.toContain(':'); // no parameterized route yet; extend this test when one appears
      const response = await call(auth.baseUrl, method, path, {
        origin: FOREIGN_ORIGIN,
        body: {},
      });
      expect({ route, code: (response.body as { code?: string }).code }).toEqual({
        route,
        code: 'ORIGIN_NOT_ALLOWED',
      });
    }
  });
});

describe('the CSRF token on requests of a signed-in session', () => {
  it('refuses a missing or wrong token from an allowed origin, without reaching the handler', async () => {
    const session = await signedIn();
    expectRefused(await logout(session.cookie, { csrfToken: null }), 'CSRF_TOKEN_INVALID');
    expectRefused(
      await logout(session.cookie, { csrfToken: 'A'.repeat(43) }),
      'CSRF_TOKEN_INVALID',
    );
    expectRefused(
      await logout(session.cookie, { csrfToken: flipLastCharacter(session.csrfToken) }),
      'CSRF_TOKEN_INVALID',
    );
    expect(await stillSignedIn(session.cookie)).toBe(true);
  });

  it('accepts the request when both the origin and the token are right', async () => {
    const session = await signedIn();
    const response = await logout(session.cookie, { csrfToken: session.csrfToken });
    expect(response.status).toBe(204);
    expect(await stillSignedIn(session.cookie)).toBe(false);
  });

  it("refuses one session's token on another session, also of the same user", async () => {
    const a = await signedIn();
    const b = await signedIn();
    expectRefused(await logout(b.cookie, { csrfToken: a.csrfToken }), 'CSRF_TOKEN_INVALID');
    const account = await createPasswordAccount(db, hasher);
    const first = await signIn(auth.baseUrl, account);
    const second = await signIn(auth.baseUrl, account);
    expectRefused(
      await logout(second, { csrfToken: knownCsrfToken(first) ?? null }),
      'CSRF_TOKEN_INVALID',
    );
    expect(await stillSignedIn(b.cookie)).toBe(true);
    expect(await stillSignedIn(second)).toBe(true);
  });

  it('returns the session-bound token from login and GET /me, derived under its own purpose', async () => {
    const account = await createPasswordAccount(db, hasher);
    const login = await call(auth.baseUrl, 'POST', '/auth/login', {
      body: { email: account.email, password: TEST_PASSWORD },
    });
    expect(login.status).toBe(200);
    const sessions = await db.$queryRaw<{ id: string }[]>`
      SELECT id::text AS id FROM sessions WHERE user_id = ${account.userId}::uuid`;
    const sessionId = sessions[0]?.id ?? '';
    const expected = deriveCsrfToken(testTokenKeys(), 1, sessionId);
    expect(login.body).toMatchObject({ userId: account.userId, csrfToken: expected });
    const me = await call(auth.baseUrl, 'GET', '/me', { cookie: login.sessionCookie ?? '' });
    expect(me.body).toMatchObject({ csrfToken: expected });
  });

  it('subjects the session-less login to the origin check only', async () => {
    const account = await createPasswordAccount(db, hasher);
    const body = { email: account.email, password: TEST_PASSWORD };
    const ok = await call(auth.baseUrl, 'POST', '/auth/login', { body, csrfToken: null });
    expect(ok.status).toBe(200);
    const crossOrigin = await call(auth.baseUrl, 'POST', '/auth/login', {
      body,
      origin: FOREIGN_ORIGIN,
    });
    expectRefused(crossOrigin, 'ORIGIN_NOT_ALLOWED');
    expect(crossOrigin.sessionCookie).toBeUndefined();
    const counts = await db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM sessions WHERE user_id = ${account.userId}::uuid`;
    expect(counts[0]?.n).toBe(1);
  });

  it('requires the CSRF token on a login that carries a live session, and only then', async () => {
    const account = await createPasswordAccount(db, hasher);
    const body = { email: account.email, password: TEST_PASSWORD };
    const cookie = await signIn(auth.baseUrl, account);
    const other = await signedIn();
    const sessionCount = async (): Promise<number | undefined> =>
      (
        await db.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM sessions WHERE user_id = ${account.userId}::uuid`
      )[0]?.n;

    for (const csrfToken of [
      null,
      flipLastCharacter(knownCsrfToken(cookie) ?? ''),
      other.csrfToken,
    ]) {
      const refused = await call(auth.baseUrl, 'POST', '/auth/login', { body, cookie, csrfToken });
      expectRefused(refused, 'CSRF_TOKEN_INVALID');
      expect(refused.sessionCookie).toBeUndefined();
    }
    // Refused before the handler: the session it carried is not revoked, none was created.
    expect(await stillSignedIn(cookie)).toBe(true);
    expect(await sessionCount()).toBe(1);

    // With the session's own token the sign-in rotates the session.
    const rotated = await call(auth.baseUrl, 'POST', '/auth/login', { body, cookie });
    expect(rotated.status).toBe(200);
    expect(await stillSignedIn(cookie)).toBe(false);
    expect(await sessionCount()).toBe(2);

    // A cookie whose session is no longer live carries no session: origin check only.
    const stale = await call(auth.baseUrl, 'POST', '/auth/login', {
      body,
      cookie,
      csrfToken: null,
    });
    expect(stale.status).toBe(200);
  });

  it('never writes the CSRF token to a log line', async () => {
    const session = await signedIn();
    await logout(session.cookie, { csrfToken: session.csrfToken });
    await auth.capture.waitFor((entry) => entry.res !== undefined);
    expect(auth.capture.raw()).not.toContain(session.csrfToken);
  });
});

describe('safe methods and CORS', () => {
  it('lets safe methods through without an origin or a token', async () => {
    const session = await signedIn();
    for (const origin of [null, FOREIGN_ORIGIN, 'null']) {
      const me = await call(auth.baseUrl, 'GET', '/me', {
        cookie: session.cookie,
        origin,
        csrfToken: null,
      });
      expect(me.status).toBe(200);
      const head = await call(auth.baseUrl, 'HEAD', '/health/live', { origin });
      expect(head.status).toBe(200);
    }
  });

  it('sends no CORS header to any origin: only same-origin pages can read responses', async () => {
    const session = await signedIn();
    for (const origin of ['https://app.workaholyx.test', FOREIGN_ORIGIN]) {
      const preflight = await call(auth.baseUrl, 'OPTIONS', '/auth/logout', {
        origin,
        headers: {
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type,x-csrf-token',
        },
      });
      const read = await call(auth.baseUrl, 'GET', '/me', { cookie: session.cookie, origin });
      for (const response of [preflight, read]) {
        const corsHeaders = [...response.headers.keys()].filter((name) =>
          name.startsWith('access-control-'),
        );
        expect(corsHeaders).toEqual([]);
      }
    }
  });
});
