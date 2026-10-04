// B1.10 rate limits over real HTTP (System Design §7.1), with an injected
// clock instead of waiting and small rules instead of the production numbers
// (TUNING_VALUES replaced in the testing module). Counters are per process and
// in memory; each test starts a day later on the fake clock, so every window
// of the previous test has ended.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';

import { TUNING_VALUES } from '../config/config.module.js';
import {
  type RateLimitRule,
  TUNING_VALUES_V1,
  type TuningValues,
} from '../config/tuning-values.js';
import type { PrismaClient } from '../database/prisma-client.js';
import { PasswordHasher } from '../identity/password-hasher.js';
import {
  type AuthTestApp,
  call,
  type CallOptions,
  createPasswordAccount,
  type HttpResult,
  registeredRoutes,
  signIn,
  startAuthApp,
  TEST_PASSWORD,
} from '../testing/http/auth-test-app.js';
import {
  rateLimitHandlerCalls,
  RateLimitTestModule,
} from '../testing/http/rate-limit-test.module.js';
import { createWorkerClient } from '../testing/integration/database.js';
import type { RateLimitClock } from './rate-limiter.js';
import { RATE_LIMIT_CLOCK } from './request-rate-limiter.js';

const WINDOW_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const PUBLIC_LIMIT = 3;
const ACCOUNT_LIMIT = 2;
/** The test proxy: requests from the test client arrive from loopback. */
const LOOPBACK = '127.0.0.1';

class FakeClock implements RateLimitClock {
  now = 0;
  nowMs(): number {
    return this.now;
  }
}

function rule(limit: number): RateLimitRule {
  return { limit, windowMs: WINDOW_MS };
}

const SMALL_RULES: TuningValues = {
  ...TUNING_VALUES_V1,
  rateLimits: {
    ...TUNING_VALUES_V1.rateLimits,
    rules: {
      login: rule(PUBLIC_LIMIT),
      register: rule(PUBLIC_LIMIT),
      verifyEmail: rule(PUBLIC_LIMIT),
      passwordResetRequest: rule(PUBLIC_LIMIT),
      passwordResetConfirm: rule(PUBLIC_LIMIT),
      passwordChange: rule(ACCOUNT_LIMIT),
      googleSignIn: rule(PUBLIC_LIMIT),
      passwordAdd: rule(ACCOUNT_LIMIT),
      googleLinkStart: rule(ACCOUNT_LIMIT),
      googleLinkComplete: rule(ACCOUNT_LIMIT),
      authenticatedDefault: rule(ACCOUNT_LIMIT),
    },
  },
};

let db: PrismaClient;
let hasher: PasswordHasher;
const clock = new FakeClock();
/** Peer 127.0.0.1 is not a trusted proxy. */
let direct: AuthTestApp;
/** Peer 127.0.0.1 is a trusted proxy. */
let behindProxy: AuthTestApp;

function startWithSmallRules(trustedProxyAddresses: string[]): Promise<AuthTestApp> {
  return startAuthApp({
    imports: [RateLimitTestModule],
    environment: { trustedProxyAddresses },
    customize: (builder) =>
      builder
        .overrideProvider(TUNING_VALUES)
        .useValue(SMALL_RULES)
        .overrideProvider(RATE_LIMIT_CLOCK)
        .useValue(clock),
  });
}

beforeAll(async () => {
  db = createWorkerClient();
  direct = await startWithSmallRules([]);
  behindProxy = await startWithSmallRules([LOOPBACK]);
  hasher = direct.app.get(PasswordHasher);
});

beforeEach(() => {
  clock.now += DAY_MS;
  rateLimitHandlerCalls.reset();
});

afterAll(async () => {
  await direct.close();
  await behindProxy.close();
  await db.$disconnect();
});

function post(app: AuthTestApp, path: string, options: CallOptions = {}): Promise<HttpResult> {
  return call(app.baseUrl, 'POST', path, options);
}

function expectLimited(response: HttpResult, retryAfterSeconds: number): void {
  expect(response.status).toBe(429);
  expect(response.body).toEqual({
    code: 'RATE_LIMITED',
    message: 'Too many requests. Try again later.',
    details: [],
    requestId: expect.any(String),
  });
  expect(response.headers.get('retry-after')).toBe(String(retryAfterSeconds));
}

describe('the rate-limit guard', () => {
  it('passes the request at the limit and refuses the next one with 429 and Retry-After, before the handler', async () => {
    for (let i = 0; i < PUBLIC_LIMIT; i++) {
      expect((await post(direct, '/__test/rate-limit/public-a')).status).toBe(200);
    }
    expect(rateLimitHandlerCalls.publicA).toBe(PUBLIC_LIMIT);
    expectLimited(await post(direct, '/__test/rate-limit/public-a'), 60);
    clock.now += 45_500;
    expectLimited(await post(direct, '/__test/rate-limit/public-a'), 15);
    expect(rateLimitHandlerCalls.publicA).toBe(PUBLIC_LIMIT);
  });

  it('opens a new window when the old one ends, and not before', async () => {
    for (let i = 0; i < PUBLIC_LIMIT; i++) await post(direct, '/__test/rate-limit/public-a');
    clock.now += WINDOW_MS - 1;
    expectLimited(await post(direct, '/__test/rate-limit/public-a'), 1);
    clock.now += 1;
    expect((await post(direct, '/__test/rate-limit/public-a')).status).toBe(200);
    expect(rateLimitHandlerCalls.publicA).toBe(PUBLIC_LIMIT + 1);
  });

  it('counts each route separately', async () => {
    for (let i = 0; i < PUBLIC_LIMIT; i++) await post(direct, '/__test/rate-limit/public-a');
    expect((await post(direct, '/__test/rate-limit/public-a')).status).toBe(429);
    expect((await post(direct, '/__test/rate-limit/public-b')).status).toBe(200);
  });

  it('counts authenticated requests per account and route, with the default rule', async () => {
    const alice = await signIn(direct.baseUrl, await createPasswordAccount(db, hasher));
    const bob = await signIn(direct.baseUrl, await createPasswordAccount(db, hasher));
    const get = (cookie: string, path: string) =>
      call(direct.baseUrl, 'GET', `/__test/rate-limit/${path}`, { cookie });

    for (let i = 0; i < ACCOUNT_LIMIT; i++)
      expect((await get(alice, 'account-a')).status).toBe(200);
    expectLimited(await get(alice, 'account-a'), 60);
    expect((await get(alice, 'account-b')).status).toBe(200);
    expect((await get(bob, 'account-a')).status).toBe(200);
    expect(rateLimitHandlerCalls.accountA).toBe(ACCOUNT_LIMIT + 1);

    // Another session of the same account shares the account's counter.
    const aliceAgain = await signIn(direct.baseUrl, { email: await emailOf(alice) });
    expect((await get(aliceAgain, 'account-a')).status).toBe(429);
  });

  it('does not count a request an earlier guard refused', async () => {
    for (let i = 0; i < PUBLIC_LIMIT + 2; i++) {
      const refused = await post(direct, '/__test/rate-limit/public-a', {
        origin: 'https://evil.example.test',
      });
      expect(refused.status).toBe(403);
    }
    for (let i = 0; i < PUBLIC_LIMIT; i++) {
      expect((await post(direct, '/__test/rate-limit/public-a')).status).toBe(200);
    }
  });
});

describe('the client IP of an unauthenticated request', () => {
  it('ignores X-Forwarded-For from a peer that is not a trusted proxy: a new value per request does not evade the limit', async () => {
    for (let i = 0; i < PUBLIC_LIMIT; i++) {
      const response = await post(direct, '/__test/rate-limit/public-a', {
        headers: { 'x-forwarded-for': `203.0.113.${String(i + 1)}` },
      });
      expect(response.status).toBe(200);
    }
    const spoofed = await post(direct, '/__test/rate-limit/public-a', {
      headers: { 'x-forwarded-for': '198.51.100.99' },
    });
    expectLimited(spoofed, 60);
    expect(rateLimitHandlerCalls.publicA).toBe(PUBLIC_LIMIT);
  });

  it('uses the address a trusted proxy appended, so clients behind it are counted apart', async () => {
    const from = (client: string) =>
      post(behindProxy, '/__test/rate-limit/public-a', { headers: { 'x-forwarded-for': client } });
    for (let i = 0; i < PUBLIC_LIMIT; i++) expect((await from('203.0.113.5')).status).toBe(200);
    expect((await from('203.0.113.5')).status).toBe(429);
    expect((await from('203.0.113.6')).status).toBe(200);
    // An entry the client wrote before the proxy's own is ignored.
    expect((await from('203.0.113.77, 203.0.113.5')).status).toBe(429);
    // Two addresses of one IPv6 /64 share a counter.
    for (let i = 0; i < PUBLIC_LIMIT; i++) {
      expect((await from(`2001:db8:5:6::${String(i + 1)}`)).status).toBe(200);
    }
    expect((await from('2001:db8:5:6:ffff::9')).status).toBe(429);
    expect((await from('2001:db8:5:7::1')).status).toBe(200);
  });
});

describe('the rules on the application routes', () => {
  it('limits sign-in attempts per client IP, also when the password is right', async () => {
    const account = await createPasswordAccount(db, hasher);
    const body = { email: account.email, password: TEST_PASSWORD };
    for (let i = 0; i < PUBLIC_LIMIT; i++) {
      expect((await post(direct, '/auth/login', { body })).status).toBe(200);
    }
    const limited = await post(direct, '/auth/login', { body });
    expectLimited(limited, 60);
    expect(limited.sessionCookie).toBeUndefined();
    const sessions = await db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM sessions WHERE user_id = ${account.userId}::uuid`;
    expect(sessions[0]?.n).toBe(PUBLIC_LIMIT);
  });

  it('limits every public state-changing route of the app', async () => {
    const limitedRoutes: string[] = [];
    const unlimitedRoutes: string[] = [];
    for (const route of registeredRoutes(direct.app)) {
      const [method, path] = route.split(' ') as ['GET' | 'POST', string];
      if (method === 'GET') continue;
      const first = await call(direct.baseUrl, method, path, { body: {} });
      if (first.status === 401) continue; // authenticated: counted per account (default rule)
      for (let i = 1; i < PUBLIC_LIMIT; i++) await call(direct.baseUrl, method, path, { body: {} });
      const over = await call(direct.baseUrl, method, path, { body: {} });
      (over.status === 429 ? limitedRoutes : unlimitedRoutes).push(route);
    }
    expect(unlimitedRoutes).toEqual([]);
    expect(limitedRoutes).toEqual(
      expect.arrayContaining([
        'POST /auth/google',
        'POST /auth/login',
        'POST /auth/password-reset/confirm',
        'POST /auth/password-reset/request',
        'POST /auth/register',
        'POST /auth/verify-email',
      ]),
    );
  });

  it('does not limit the health routes', async () => {
    for (let i = 0; i < PUBLIC_LIMIT * 3; i++) {
      expect((await call(direct.baseUrl, 'GET', '/health/live')).status).toBe(200);
    }
  });
});

async function emailOf(cookie: string): Promise<string> {
  const me = await call(direct.baseUrl, 'GET', '/me', { cookie });
  return (me.body as { email: string }).email;
}
