import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, type Response, test } from '@playwright/test';
import { CLIENT_VERSION, CLIENT_VERSION_HEADER } from '@workaholyx/contracts';
import { clientAddress, registeredAccount, verifiedAccount } from './accounts';
import {
  digest,
  googleWebOrigin,
  plainWebOrigin,
  recorded,
  type RecordedRequest,
  webOrigin,
} from './stack';

const SESSION_COOKIE = '__Host-workaholyx-session';

test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': clientAddress() });
});

/** Sends the request with the page's own fetch and returns the answer as the browser got it. */
async function send(page: Page, method: string, path: string, body?: object): Promise<Response> {
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => new URL(candidate.url()).pathname === path),
    page.evaluate(
      async (request) => {
        const answer = await fetch(request.path, {
          method: request.method,
          headers: request.headers,
          body: request.body,
        });
        // Chromium holds the answer back from the test until the page has read it.
        await answer.arrayBuffer();
      },
      {
        method,
        path,
        headers: {
          [CLIENT_VERSION_HEADER]: String(CLIENT_VERSION),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
    ),
  ]);
  return response;
}

/** What the API received and answered for this response, matched by its request ID. */
async function recordOf(response: Response): Promise<RecordedRequest> {
  const id = await response.headerValue('x-request-id');
  const record = (await recorded()).find((candidate) => candidate.sent['x-request-id'] === id);
  if (record === undefined) throw new Error('The API has no answer with this X-Request-Id.');
  return record;
}

/** Opens a page of another origin in this browser and calls `work` with that origin. */
async function onAnotherOrigin(
  page: Page,
  host: string,
  work: (origin: string) => Promise<void>,
): Promise<void> {
  // A page of our own would be stopped by its policy (connect-src) before the API is asked.
  const other = createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end('<!doctype html><title>Another site</title>');
  });
  other.listen(0, host);
  await once(other, 'listening');
  try {
    const origin = `http://${host}:${String((other.address() as AddressInfo).port)}`;
    await page.goto(origin);
    await work(origin);
  } finally {
    other.closeAllConnections();
    other.close();
  }
}

async function hasSessionCookie(page: Page): Promise<boolean> {
  return (await page.context().cookies()).some((cookie) => cookie.name === SESSION_COOKIE);
}

test('signs in and out through /api', async ({ page }) => {
  const { name, email, password } = await verifiedAccount();
  await page.goto(webOrigin());

  const signIn = await send(page, 'POST', '/api/auth/login', { email, password });
  expect(signIn.status()).toBe(200);
  expect(await hasSessionCookie(page)).toBe(true);
  const received = await recordOf(signIn);
  expect(received.path).toBe('/auth/login');
  expect(received.received.origin).toBe(webOrigin());

  const me = await send(page, 'GET', '/api/me');
  expect(me.status()).toBe(200);
  expect(await me.json()).toMatchObject({ data: { name, email, emailVerified: true } });

  expect((await send(page, 'POST', '/api/auth/logout')).status()).toBe(204);
  expect(await hasSessionCookie(page)).toBe(false);
  expect((await send(page, 'GET', '/api/me')).status()).toBe(401);
});

test('refuses a sign-in sent from another origin', async ({ page }) => {
  const { email, password } = await registeredAccount();
  await onAnotherOrigin(page, '127.0.0.1', async (otherOrigin) => {
    const before = (await recorded()).length;
    await page.evaluate(
      async ({ url, body }) => {
        // What a hostile page can send without asking first (no CORS preflight).
        await fetch(url, { method: 'POST', mode: 'no-cors', credentials: 'include', body });
      },
      { url: `${webOrigin()}/api/auth/login`, body: JSON.stringify({ email, password }) },
    );

    const requests = (await recorded()).slice(before);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: 'POST',
      path: '/auth/login',
      received: { origin: otherOrigin, 'sec-fetch-site': 'cross-site' },
      status: 403,
    });
    expect(JSON.parse(requests[0]?.body ?? '')).toMatchObject({ code: 'FORBIDDEN' });
    expect(await hasSessionCookie(page)).toBe(false);
  });
});

test('refuses a sign-out sent from another port of localhost', async ({ page }) => {
  const { email, password } = await registeredAccount();
  await page.goto(webOrigin());
  // The redirect of a person who is signed out: Firefox gives up a load that starts during it.
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  expect((await send(page, 'POST', '/api/auth/login', { email, password })).status()).toBe(200);

  await onAnotherOrigin(page, 'localhost', async (otherOrigin) => {
    const before = (await recorded()).length;
    await page.evaluate(async (url) => {
      await fetch(url, { method: 'POST', mode: 'no-cors', credentials: 'include' });
    }, `${webOrigin()}/api/auth/logout`);

    const requests = (await recorded()).slice(before);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      path: '/auth/logout',
      received: { origin: otherOrigin, 'sec-fetch-site': 'same-site' },
      status: 403,
    });
    // Ports share a site, so SameSite did not hold the cookie back: only the API's check refused.
    expect(requests[0]?.received.cookie).toBeDefined();
  });

  await page.goto(webOrigin());
  expect((await send(page, 'GET', '/api/me')).status()).toBe(200);
});

test('stops a JSON request of another origin at the preflight', async ({ page }) => {
  await onAnotherOrigin(page, '127.0.0.1', async () => {
    const before = (await recorded()).length;
    const outcome = await page.evaluate(
      (url) =>
        fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        }).then(
          () => 'answered',
          () => 'blocked',
        ),
      `${webOrigin()}/api/auth/login`,
    );
    expect(outcome).toBe('blocked');
    const methods = (await recorded()).slice(before).map(({ method }) => method);
    expect(methods).toEqual(['OPTIONS']);
  });
});

test('never requests a path of the API for the image route', async ({ request }) => {
  const before = (await recorded()).length;
  expect((await request.get(`${webOrigin()}${IMAGE_OF_API}`)).status()).toBe(404);
  const paths = (await recorded()).slice(before).map(({ path }) => path);
  expect(paths).not.toContain('/health/ready');
});

test('passes the answer through unchanged', async ({ page }) => {
  // Of the connection between two servers, not of the answer (RFC 9110 section 7.6.1), and the
  // body's transfer form, which the web app may change.
  const connectionHeaders = new Set(['connection', 'keep-alive', 'transfer-encoding']);

  async function expectUnchanged(response: Response): Promise<RecordedRequest> {
    const record = await recordOf(response);
    expect(response.status()).toBe(record.status);
    for (const [name, value] of Object.entries(record.sent)) {
      if (connectionHeaders.has(name)) continue;
      const got = await response.headerValue(name);
      // The digest, so a failure never prints the session token.
      expect(name === 'set-cookie' ? digest(got ?? '') : got, name).toBe(value);
    }
    return record;
  }

  const { email, password } = await registeredAccount();
  await page.goto(webOrigin());

  const signIn = await send(page, 'POST', '/api/auth/login', { email, password });
  expect(await signIn.text()).toBe((await expectUnchanged(signIn)).body);
  const cookie = (await signIn.headerValue('set-cookie')) ?? '';
  expect(cookie.replace(/=[^;]+/, '=<token>')).toMatch(
    /^__Host-workaholyx-session=<token>; .*Path=\/; .*HttpOnly; Secure; SameSite=Lax$/,
  );

  // The API's 404, not the web app's page.
  const missing = await send(page, 'GET', '/api/no-such-route');
  expect(await missing.text()).toBe((await expectUnchanged(missing)).body);
  expect(await missing.json()).toMatchObject({ code: 'NOT_FOUND', status: 404 });

  // The API's own limit of 10 sign-ins per email address in 10 minutes.
  let refused = signIn;
  for (let attempt = 0; attempt < 10 && refused.status() !== 429; attempt += 1) {
    const wrong = { email, password: 'fake-wrong-password' };
    refused = await send(page, 'POST', '/api/auth/login', wrong);
  }
  expect(refused.status()).toBe(429);
  const record = await expectUnchanged(refused);
  expect(Number(record.sent['retry-after'])).toBeGreaterThan(0);
  expect(await refused.json()).toMatchObject({ code: 'RATE_LIMITED', status: 429, data: null });
  expect(await refused.text()).toBe(record.body);
});

// Written out here, not taken from the code: the production policy has nothing of development's.
const POLICY = [
  "default-src 'self'",
  "script-src 'self' 'nonce-<nonce>' 'strict-dynamic'",
  "style-src 'self' 'nonce-<nonce>' " +
    // The toast library's style sheet: empty when it is added, then filled.
    "'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=' " +
    "'sha256-StEaX+se6YS7pqjzrzMIA0KaX9zF/8zAhvQXZAe5epY='",
  "style-src-attr 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

// What a page with Google's button adds: these three sources, a popup that keeps its opener, and our origin
// as the referrer.
const GOOGLE_POLICY = POLICY.replace(
  '; style-src-attr',
  ' https://accounts.google.com/gsi/style; style-src-attr',
)
  .replace("connect-src 'self'", "connect-src 'self' https://accounts.google.com/gsi/")
  .replace('; object-src', '; frame-src https://accounts.google.com/gsi/; object-src');

// Next.js's image route, asked for a path of the API that the reverse proxy keeps private.
const IMAGE_OF_API = '/_next/image?url=%2Fapi%2Fhealth%2Fready&w=64&q=75';

const PATHS = [
  '/',
  '/settings',
  '/check-email',
  '/forgot-password',
  '/verify-email',
  '/reset-password',
  '/design-system',
  '/sign-in/more',
  '/no-such-page',
  // Only starts like the image route, so it is a page.
  '/_next/imagefoo',
  IMAGE_OF_API,
];
// Without a client ID the last one is a 404, with the policy of every other page.
const GOOGLE_PATHS = ['/sign-in', '/register', '/settings/google'];

// All from one build: only what the server is started with differs.
for (const [server, origin, google] of [
  ['without a Google client ID', webOrigin, false],
  ['with one of spaces only', plainWebOrigin, false],
  ['with a Google client ID', googleWebOrigin, true],
] as const) {
  for (const path of [...PATHS, ...GOOGLE_PATHS]) {
    test(`sends the policy with a fresh nonce ${server}: ${path}`, async ({ request }) => {
      const withButton = google && GOOGLE_PATHS.includes(path);
      const nonces: string[] = [];
      for (let visit = 0; visit < 2; visit += 1) {
        const headers = (await request.get(`${origin()}${path}`)).headers();
        const policy = headers['content-security-policy'] ?? '';
        const nonce = /'nonce-([^']+)'/.exec(policy)?.[1] ?? '';
        expect(policy.replaceAll(`'nonce-${nonce}'`, "'nonce-<nonce>'")).toBe(
          withButton ? GOOGLE_POLICY : POLICY,
        );
        nonces.push(nonce);
        expect(headers).toMatchObject({
          'cross-origin-opener-policy': withButton ? 'same-origin-allow-popups' : 'same-origin',
          'referrer-policy': withButton ? 'strict-origin' : 'no-referrer',
          'x-content-type-options': 'nosniff',
          'permissions-policy': 'camera=(), microphone=(), geolocation=()',
        });
        expect(headers['x-powered-by']).toBeUndefined();
      }
      expect(nonces[0]).toMatch(/^[A-Za-z0-9+/]{22}==$/);
      expect(nonces[1]).toMatch(/^[A-Za-z0-9+/]{22}==$/);
      expect(nonces[1]).not.toBe(nonces[0]);
    });
  }
}

for (const path of ['/', '/no-such-page']) {
  test(`runs its own scripts and logs no violation: ${path}`, async ({ page }) => {
    const problems: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'error' || message.type() === 'warning') problems.push(message.text());
    });
    page.on('pageerror', (error) => problems.push(error.message));
    await page.goto(`${webOrigin()}${path}`, { waitUntil: 'networkidle' });
    // React marks the document once its scripts have run and taken over the page.
    await expect
      .poll(() =>
        page.evaluate(() => Object.keys(document).some((key) => key.startsWith('__react'))),
      )
      .toBe(true);
    // The browser reports the 404 of the document itself, and the 401 that says nobody is signed in.
    expect(problems.filter((text) => !/status of 40[14]/.test(text))).toEqual([]);
  });
}

test('blocks an inline script without the nonce', async ({ page }) => {
  // Text that reached the page's HTML as markup. A script that a trusted script adds is not the
  // case: 'strict-dynamic' allows it on purpose.
  await page.route(`${webOrigin()}/`, async (route) => {
    const answer = await route.fetch();
    const policy = answer.headers()['content-security-policy'] ?? '';
    const nonce = /'nonce-([^']+)'/.exec(policy)?.[1] ?? '';
    const scripts =
      '<script>document.documentElement.dataset.injected = "yes"</script>' +
      '<img src="data:," alt="" onerror="document.documentElement.dataset.injected = \'yes\'">' +
      `<script nonce="${nonce}">document.documentElement.dataset.trusted = "yes"</script>`;
    const body = (await answer.text()).replace('</body>', `${scripts}</body>`);
    await route.fulfill({ response: answer, body });
  });
  const violations: string[] = [];
  await page.exposeFunction('reportViolation', (directive: string) => violations.push(directive));
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      (window as unknown as { reportViolation(directive: string): void }).reportViolation(
        event.effectiveDirective,
      );
    });
  });

  await page.goto(webOrigin());
  await expect.poll(() => violations.toSorted()).toEqual(['script-src-attr', 'script-src-elem']);
  const { injected, trusted } = await page.evaluate(() => {
    const { dataset } = document.documentElement;
    return { injected: dataset.injected, trusted: dataset.trusted };
  });
  // The script with the nonce ran, so the others could have.
  expect(trusted).toBe('yes');
  expect(injected).toBeUndefined();
});

test('has no accessibility violation', async ({ page }) => {
  await page.goto(webOrigin());
  // A change of page leaves the title empty for a moment, which axe would report.
  await expect(page).toHaveTitle('Sign in · Workaholyx');
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
});
