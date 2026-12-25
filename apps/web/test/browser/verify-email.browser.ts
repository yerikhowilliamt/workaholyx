// The pages emailed links open: first what holds for both, then the verification of an address.
// The links are read from the real emails; where the real API cannot give an answer on demand,
// the test writes it and says so.
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, type Request, test } from '@playwright/test';
import { CLIENT_VERSION, CLIENT_VERSION_HEADER } from '@workaholyx/contracts';
import {
  type Account,
  clientAddress,
  emailedLink,
  registeredAccount,
  tokenOf,
  verifiedAccount,
} from './accounts';
import { printed, webOrigin } from './stack';

test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': clientAddress() });
});

const CONFIRM = '**/api/auth/email-verification/confirm';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const heading = (page: Page, name: string) => page.getByRole('heading', { name, level: 1 });
const alert = (page: Page) => page.getByRole('main').getByRole('alert');
const verify = (page: Page) => button(page, 'Verify email');
const proceed = (page: Page) => page.getByRole('link', { name: 'Continue' });
const NO_LINK = 'This link does not work';
/** Of the right form, and in no email. */
const UNKNOWN = 'A'.repeat(43);

/** Each page with its title and the button that uses the link. */
const PAGES = [
  ['/verify-email', 'Verify your email', 'Verify email'],
  ['/reset-password', 'Choose a new password', 'Save password'],
] as const;

async function post(page: Page, path: string, data: object): Promise<void> {
  const answer = await page.request.post(`${webOrigin()}/api${path}`, {
    headers: { [CLIENT_VERSION_HEADER]: String(CLIENT_VERSION), Origin: webOrigin() },
    data,
  });
  expect(answer.ok()).toBe(true);
}

/** Signs the browser in; the page that is open hears nothing of it. */
const signIn = (page: Page, { email, password }: Account) =>
  post(page, '/auth/login', { email, password });

/** The link of a new account's email to `path`. */
async function newLink(page: Page, path: string): Promise<string> {
  const { email } = await registeredAccount();
  if (path === '/reset-password') await post(page, '/auth/password-reset', { email });
  return emailedLink(email, path);
}

/** Changes the page inside the app, without a load. */
const goInApp = (page: Page, path: string) =>
  page.evaluate((to) => {
    (window as unknown as { next: { router: { push(path: string): void } } }).next.router.push(to);
  }, path);

/** Counts the requests to `url` that leave the page. */
function count(page: Page, url: RegExp): () => number {
  let requests = 0;
  page.on('request', (request) => {
    if (url.test(request.url())) requests += 1;
  });
  return () => requests;
}

for (const [path, title, action] of PAGES) {
  test(`keeps the token out of everything but the request that uses it: ${path}`, async ({
    page,
  }) => {
    const requests: Request[] = [];
    page.on('request', (request) => requests.push(request));
    const console: string[] = [];
    page.on('console', (message) => console.push(message.text()));
    // The address at the moment the app sends each of its requests, over every load.
    const addresses: string[] = [];
    await page.exposeFunction('reportAddress', (address: string) => addresses.push(address));
    await page.addInitScript(() => {
      const send = window.fetch.bind(window);
      window.fetch = (...request) => {
        (window as unknown as { reportAddress(address: string): void }).reportAddress(
          location.href,
        );
        return send(...request);
      };
    });
    const [first, second] = [await newLink(page, path), await newLink(page, path)];
    const tokens = [tokenOf(first), tokenOf(second)];
    expect(tokens[0]).not.toBe(tokens[1]);
    const clean = async () => {
      expect(page.url()).toBe(`${webOrigin()}${path}`);
      return page.evaluate(() =>
        JSON.stringify([
          Object.entries(localStorage),
          Object.entries(sessionStorage),
          document.cookie,
          history.state,
          document.documentElement.outerHTML,
        ]),
      );
    };

    const me = page.waitForResponse('**/api/me');
    await page.goto(first);
    await me;
    await expect(button(page, action)).toBeVisible();
    await expect(heading(page, title)).toBeFocused();
    const held = [await clean()];
    // Another link pasted into the same tab.
    const meAgain = page.waitForResponse('**/api/me');
    await page.evaluate((hash) => {
      location.hash = hash;
    }, new URL(second).hash);
    await meAgain;
    await expect(button(page, action)).toBeVisible();
    held.push(await clean());

    if (path === '/reset-password') {
      await page.getByLabel('New password', { exact: true }).fill('fake-password-new');
    }
    await button(page, action).click();
    await expect(heading(page, title)).toBeHidden();
    held.push(await clean());
    // Links of the page, which the router also loads ahead of the click.
    await page.getByRole('main').getByRole('link').last().click();
    await expect(heading(page, 'Sign in')).toBeVisible();
    await expect(page).toHaveURL(/\/sign-in/);
    await page.goBack();
    await expect(heading(page, NO_LINK)).toBeVisible();
    held.push(await clean());

    expect(addresses.length).toBeGreaterThan(3);
    const sent = await Promise.all(
      requests.map(async (request) =>
        JSON.stringify([
          request.url(),
          // A request the reload cut off has no more than these.
          await request.allHeaders().catch(() => request.headers()),
        ]),
      ),
    );
    expect(sent.some((request) => request.includes('_rsc='))).toBe(true);
    const places = { addresses, sent, held, console, printed: [printed()] };
    for (const [place, texts] of Object.entries(places)) {
      for (const token of tokens) {
        // Not toContain, which would print the token.
        expect(
          texts.some((text) => text.includes(token)),
          `the token is in: ${place}`,
        ).toBe(false);
      }
    }
    // The second link's token, once, where it belongs.
    const bodies = requests.map((request) => request.postData() ?? '').filter(Boolean);
    expect(bodies.filter((body) => body.includes(tokens[1] ?? ''))).toHaveLength(1);
    expect(bodies.filter((body) => body.includes(tokens[0] ?? ''))).toHaveLength(0);
  });

  test(`offers a new link for one that does not work: ${path}`, async ({ page }) => {
    const confirmed = count(page, /\/confirm$/);
    await page.goto(`${webOrigin()}${path}`);
    await expect(heading(page, NO_LINK)).toBeFocused();
    const text = await page.getByRole('main').innerText();
    for (const token of ['', 'short', `${UNKNOWN}A`, '%E0%A4%A']) {
      await page.goto('about:blank');
      await page.goto(`${webOrigin()}${path}#token=${token}`);
      await expect(heading(page, NO_LINK), token).toBeVisible();
      expect(await page.getByRole('main').innerText()).toBe(text);
    }
    expect(confirmed()).toBe(0);

    await page.goto(`${webOrigin()}${path}#token=${UNKNOWN}`);
    if (path === '/reset-password') {
      await page.getByLabel('New password', { exact: true }).fill('fake-password-new');
    }
    await button(page, action).click();
    await expect(heading(page, NO_LINK)).toBeFocused();
    expect(await page.getByRole('main').innerText()).toBe(text);
    expect(confirmed()).toBe(1);
  });

  test(`uses a token only on the page its link opened: ${path}`, async ({ page }) => {
    await page.goto(`${webOrigin()}/sign-in#token=${UNKNOWN}`);
    await expect(button(page, 'Sign in')).toBeVisible();
    expect(page.url()).toBe(`${webOrigin()}/sign-in`);
    await goInApp(page, path);
    await expect(heading(page, NO_LINK)).toBeVisible();

    const other = path === '/verify-email' ? '/reset-password' : '/verify-email';
    await page.goto(`${webOrigin()}${other}#token=${UNKNOWN}`);
    await expect(heading(page, NO_LINK)).toBeHidden();
    await goInApp(page, path);
    await expect(page).toHaveURL(`${webOrigin()}${path}`);
    await expect(heading(page, NO_LINK)).toBeVisible();
  });

  test(`forgets the token when the person leaves the page: ${path}`, async ({ page }) => {
    await page.goto(`${webOrigin()}${path}#token=${UNKNOWN}`);
    await expect(button(page, action)).toBeVisible();
    await goInApp(page, '/sign-in');
    await expect(heading(page, 'Sign in')).toBeVisible();
    await page.goBack();
    await expect(heading(page, NO_LINK)).toBeVisible();
  });

  test(`sends no form in the HTML of the server: ${path}`, async ({ page }) => {
    const account = await verifiedAccount('Person A');
    await signIn(page, account);
    const html = await (await page.request.get(`${webOrigin()}${path}`)).text();
    expect(html).toContain('</html>');
    expect(html).toContain(title);
    expect(html).not.toContain('<form');
    expect(html).not.toContain(account.email);
  });

  for (const who of ['signed out', 'unverified', 'verified'] as const) {
    test(`opens ${path} for a person who is ${who}, and names nobody`, async ({ page }) => {
      const account = who === 'verified' ? await verifiedAccount('Person A') : null;
      const unverified = who === 'unverified' ? await registeredAccount('Person A') : null;
      const signedIn = account ?? unverified;
      if (signedIn !== null) await signIn(page, signedIn);
      const me = page.waitForResponse('**/api/me');
      await page.goto(`${webOrigin()}${path}#token=${UNKNOWN}`);
      expect((await me).status()).toBe(signedIn === null ? 401 : 200);
      await expect(button(page, action)).toBeVisible();
      await expect(page).toHaveURL(`${webOrigin()}${path}`);
      const text = await page.getByRole('main').innerText();
      expect(text).not.toContain('Person A');
      expect(text).not.toContain('@');
    });
  }

  test(`keeps the link when another tab signs in and out: ${path}`, async ({ page, context }) => {
    const account = await verifiedAccount();
    await page.goto(await newLink(page, path));
    await expect(button(page, action)).toBeVisible();
    const other = await context.newPage();
    // The page is built again each time, so an element of the old one is gone.
    const rebuilt = async (work: () => Promise<void>) => {
      const old = await button(page, action).elementHandle();
      await work();
      await expect.poll(() => old.evaluate((element) => element.isConnected)).toBe(false);
      await expect(button(page, action)).toBeVisible();
    };
    await rebuilt(async () => {
      await other.goto(`${webOrigin()}/sign-in`);
      await other.getByLabel('Email', { exact: true }).fill(account.email);
      await other.getByLabel('Password', { exact: true }).fill(account.password);
      await button(other, 'Sign in').click();
      await expect(button(other, 'Sign out')).toBeVisible();
    });
    await rebuilt(() => button(other, 'Sign out').click());

    if (path === '/reset-password') {
      await page.getByLabel('New password', { exact: true }).fill('fake-password-new');
    }
    await button(page, action).click();
    await expect(heading(page, title)).toBeHidden();
    await expect(heading(page, NO_LINK)).toHaveCount(0);
  });
}

test('sends nothing until the click, and then once', async ({ page }) => {
  const account = await registeredAccount();
  const link = await emailedLink(account.email, '/verify-email');
  const confirmed = count(page, /\/confirm$/);
  const me = page.waitForResponse('**/api/me');
  await page.goto(link);
  await me;
  await expect(verify(page)).toBeVisible();
  // One more full round, so that a request sent without a click had its time.
  const again = page.waitForResponse('**/api/me');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await again;
  expect(confirmed()).toBe(0);

  const released = Promise.withResolvers<undefined>();
  await page.route(CONFIRM, async (route) => {
    await released.promise;
    await route.continue();
  });
  await verify(page).dblclick();
  await expect(verify(page)).toHaveAttribute('aria-busy', 'true');
  await verify(page).press('Enter');
  released.resolve(undefined);
  await expect(heading(page, 'Email verified')).toBeFocused();
  expect(confirmed()).toBe(1);

  // Signed out, so the sign-in comes next, and then the home page of a verified person.
  await proceed(page).click();
  await expect(heading(page, 'Sign in')).toBeFocused();
  await page.getByLabel('Email', { exact: true }).fill(account.email);
  await page.getByLabel('Password', { exact: true }).fill(account.password);
  await button(page, 'Sign in').click();
  await expect(page).toHaveURL(`${webOrigin()}/`);

  // The same link a second time.
  await page.goto(link);
  await verify(page).click();
  await expect(heading(page, NO_LINK)).toBeFocused();
});

test('leads the person who is signed in and has just verified to the home page', async ({
  page,
}) => {
  const account = await registeredAccount('Person A');
  await signIn(page, account);
  await page.goto(await emailedLink(account.email, '/verify-email'));
  await verify(page).click();
  await expect(heading(page, 'Email verified')).toBeVisible();
  await proceed(page).click();
  await expect(page).toHaveURL(`${webOrigin()}/`);
  await expect(page.getByText(account.name)).toBeVisible();
});

test("verifies an address while another person's account is signed in", async ({ page }) => {
  const [a, b] = [await registeredAccount('Person A'), await registeredAccount('Person B')];
  await signIn(page, b);
  await page.goto(await emailedLink(a.email, '/verify-email'));
  await verify(page).click();
  await expect(heading(page, 'Email verified')).toBeVisible();
  const text = await page.getByRole('main').innerText();
  expect(text).not.toContain('Person');
  expect(text).not.toContain('@');
  // B has still to verify, and can ask for a new email there.
  await proceed(page).click();
  await expect(page).toHaveURL(`${webOrigin()}/check-email`);
  await expect(page.getByText(b.email)).toBeVisible();
  await expect(button(page, 'Send a new email')).toBeVisible();
  await signIn(page, a);
  await page.goto(webOrigin());
  await expect(page.getByText(a.name)).toBeVisible();
});

test('can be tried again with the same link after a failure', async ({ page }) => {
  await page.goto(await newLink(page, '/verify-email'));
  // The real API fails at none of these on demand.
  const code = 'RATE_LIMITED';
  const errors = [{ code, field: null, message: "the API's own text" }];
  const failures = [
    [(route) => route.abort(), 'The server could not be reached. Check your connection.'],
    [
      (route) => route.fulfill({ status: 500, body: 'Error' }),
      'Something went wrong. Please try again.',
    ],
    [
      (route) =>
        route.fulfill({
          status: 429,
          headers: { 'Retry-After': '60' },
          json: { data: null, errors, code, status: 429 },
        }),
      'Too many attempts. Try again in 1 minute.',
    ],
  ] satisfies [Parameters<Page['route']>[1], string][];
  for (const [fail, text] of failures) {
    await page.route(CONFIRM, fail, { times: 1 });
    await verify(page).click();
    await expect(alert(page)).toHaveText(text);
  }
  await verify(page).click();
  await expect(heading(page, 'Email verified')).toBeVisible();
});

for (const scheme of ['dark', 'light'] as const) {
  test(`is accessible, by keyboard and on a phone: ${scheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    const check = async () => {
      expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
        page.viewportSize()?.width,
      );
    };
    const link = await newLink(page, '/verify-email');
    await page.goto(link);
    await expect(verify(page)).toBeVisible();
    await check();
    await page.setViewportSize({ width: 390, height: 844 });
    await check();
    expect((await verify(page).boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await page.route(CONFIRM, (route) => route.abort(), { times: 1 });
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(alert(page)).toBeVisible();
    await expect(verify(page)).toBeFocused();
    await check();
    await page.keyboard.press('Enter');
    await expect(heading(page, 'Email verified')).toBeFocused();
    await check();
    expect((await proceed(page).boundingBox())?.height).toBeGreaterThanOrEqual(44);

    await page.goto(link);
    await verify(page).press('Enter');
    await expect(heading(page, NO_LINK)).toBeFocused();
    await check();
    await page.keyboard.press('Tab');
    await expect(proceed(page)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(heading(page, 'Sign in')).toBeFocused();
  });
}
