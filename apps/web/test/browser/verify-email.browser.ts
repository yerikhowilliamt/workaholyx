// The pages emailed links open: first what holds for both, then the verification of an address.
// The links are read from the real emails; where the real API cannot give an answer on demand,
// the test writes it and says so.
import AxeBuilder from '@axe-core/playwright';
import { type BrowserContext, expect, type Page, type Request, test } from '@playwright/test';
import { CLIENT_VERSION, CLIENT_VERSION_HEADER } from '@workaholyx/contracts';
import {
  type Account,
  clientAddress,
  emailedLink,
  registeredAccount,
  tokenOf,
  verifiedAccount,
} from './accounts';
import { accountMenu, signOut } from './account-menu';
import { expectFingerSize } from './finger-size';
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

/** What each page says about a link that does not work, and the ways on it offers. */
const INVALID = {
  '/verify-email': [
    'Open the link in the email again first. If this page comes back, the link may have expired or been used already. If your email address is not verified yet, continue with your own account to get a new email. Anyone else signed in on this browser has to sign out first.',
    ['Continue'],
  ],
  '/reset-password': [
    'Open the link in the email again first. If this page comes back, the link may have expired or been used already. If you have set a new password with it, sign in. If not, request a new link. Anyone signed in on this browser has to sign out first.',
    ['Request a new link', 'Sign in'],
  ],
} as const;

/** What each page says when it does not know what became of a request. */
const UNSURE = {
  '/verify-email':
    'The answer to your request did not arrive, so the address may be verified already. Verify it again: either it is verified then, or this page says that the link does not work. In that case, Continue shows whether you still have to verify it.',
  '/reset-password':
    'The answer to your request did not arrive, so your new password may be saved already. Try to sign in with it first. If that does not work, open the link in the email again and save it once more. Anyone signed in on this browser has to sign out first.Sign in',
} as const;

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

/** Signs somebody in on the page of another tab, which tells this one. */
async function signInElsewhere(context: BrowserContext, { email, password }: Account) {
  const tab = await context.newPage();
  await context.clearCookies();
  await tab.goto(`${webOrigin()}/sign-in`);
  await tab.getByLabel('Email', { exact: true }).fill(email);
  await tab.getByLabel('Password', { exact: true }).fill(password);
  await button(tab, 'Sign in').click();
  await expect(accountMenu(tab)).toBeVisible();
}

/** Uses the link of the page. */
async function use(page: Page, path: string): Promise<void> {
  if (path === '/reset-password') {
    await page.getByLabel('New password', { exact: true }).fill('fake-password-new');
  }
  await button(page, path === '/reset-password' ? 'Save password' : 'Verify email').click();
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
    const main = page.getByRole('main');
    await expect(main.getByRole('paragraph')).toHaveText(INVALID[path][0]);
    await expect(main.getByRole('link')).toHaveText([...INVALID[path][1]]);
    const text = await main.innerText();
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

  test(`forgets the token when the browser leaves the page: ${path}`, async ({ page }) => {
    await page.goto(`${webOrigin()}${path}#token=${UNKNOWN}`);
    await expect(button(page, action)).toBeVisible();
    // Playwright's browsers keep no page for the back button, so only the event is real here.
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
    await expect(heading(page, NO_LINK)).toBeVisible();
  });

  for (const cause of ['a 401', 'another tab'] as const) {
    test(`says that it does not know the result after ${cause}: ${path}`, async ({
      page,
      context,
    }) => {
      const account = await registeredAccount();
      if (path === '/reset-password') {
        await post(page, '/auth/password-reset', { email: account.email });
      }
      const link = await emailedLink(account.email, path);
      await signIn(page, account);
      const me = page.waitForResponse('**/api/me');
      await page.goto(link);
      expect((await me).status()).toBe(200);
      // The real API has used the link; its answer is held back.
      const used = Promise.withResolvers<number>();
      const released = Promise.withResolvers<undefined>();
      await page.route(
        '**/confirm',
        async (route) => {
          const response = await route.fetch();
          used.resolve(response.status());
          await released.promise;
          await route.fulfill({ response }).catch(() => undefined);
        },
        { times: 1 },
      );
      await use(page, path);
      expect(await used.promise).toBe(204);

      const meAgain = page.waitForResponse('**/api/me');
      if (cause === 'a 401') {
        // The reset has ended the session itself.
        if (path === '/verify-email') await post(page, '/auth/logout', {});
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        expect((await meAgain).status()).toBe(401);
      } else {
        await signInElsewhere(context, await verifiedAccount());
      }
      await meAgain;
      const unsure = page.getByRole('main').getByRole('status');
      await expect(unsure).toHaveText(UNSURE[path]);
      await expect(heading(page, title)).toBeFocused();
      await expect(alert(page)).toHaveCount(0);
      expect(await page.getByRole('main').innerText()).not.toContain('@');
      // The late answer changes nothing.
      released.resolve(undefined);
      await expect(unsure).toHaveText(UNSURE[path]);

      await use(page, path);
      await expect(heading(page, NO_LINK)).toBeFocused();
    });
  }

  test(`says what another try means: ${path}`, async ({ page }) => {
    await page.goto(await newLink(page, path));
    const unsure = page.getByRole('main').getByRole('status');
    // Refused for a reason of its own, so the link is as good as before.
    await page.route(
      '**/confirm',
      (route) =>
        route.fulfill({
          status: 429,
          json: {
            data: null,
            errors: [{ code: 'RATE_LIMITED', field: null, message: "the API's own text" }],
            code: 'RATE_LIMITED',
            status: 429,
          },
        }),
      { times: 1 },
    );
    await use(page, path);
    await expect(alert(page)).toHaveText('Too many attempts. Please try again later.');
    await expect(unsure).toHaveCount(0);

    // The real API uses the link, and its answer is lost.
    await page.route(
      '**/confirm',
      async (route) => {
        expect((await route.fetch()).status()).toBe(204);
        await route.abort();
      },
      { times: 1 },
    );
    await use(page, path);
    await expect(unsure).toHaveText(UNSURE[path]);
    await use(page, path);
    await expect(heading(page, NO_LINK)).toBeFocused();
    await expect(page.getByRole('main').getByRole('paragraph')).toHaveText(INVALID[path][0]);
  });

  test(`has forgotten the token when the browser brings the page back: ${path}`, async ({
    page,
  }) => {
    await page.goto(await newLink(page, path));
    const held = Promise.withResolvers<undefined>();
    await page.route('**/confirm', () => {
      held.resolve(undefined);
    });
    await use(page, path);
    await held.promise;
    const me = page.waitForResponse('**/api/me');
    // Playwright's browsers keep no page; these are the events of one that does, in their order.
    await page.evaluate(() => {
      for (const type of ['pagehide', 'pageshow']) {
        window.dispatchEvent(new PageTransitionEvent(type, { persisted: true }));
      }
    });
    await me;
    await expect(heading(page, NO_LINK)).toBeVisible();
    await expect(button(page, action)).toHaveCount(0);
  });

  test(`takes the second link when the router writes the old address back: ${path}`, async ({
    page,
  }) => {
    const [first, second] = ['A', 'B'].map((letter) => letter.repeat(43)) as [string, string];
    await page.goto(`${webOrigin()}${path}#token=${first}`);
    await expect(button(page, action)).toBeVisible();
    const loaded = page.waitForEvent('load');
    // What the router does now and then between the change and its event.
    await page.evaluate((token) => {
      const { pathname } = location;
      location.hash = `#token=${token}`;
      history.replaceState(history.state, '', pathname);
    }, second);
    await loaded;
    await expect(button(page, action)).toBeVisible();
    const sent = page.waitForRequest('**/confirm');
    await use(page, path);
    expect((await sent).postData()).toContain(second);
  });

  test(`can use the link after a request that was cut off: ${path}`, async ({ page, context }) => {
    const link = await newLink(page, path);
    await signIn(page, await registeredAccount());
    const me = page.waitForResponse('**/api/me');
    await page.goto(link);
    await me;
    // Held, so the API never gets it.
    const held = Promise.withResolvers<undefined>();
    await page.route(
      '**/confirm',
      () => {
        held.resolve(undefined);
      },
      { times: 1 },
    );
    await use(page, path);
    await held.promise;
    await signInElsewhere(context, await verifiedAccount());
    const unsure = page.getByRole('main').getByRole('status');
    await expect(unsure).toHaveText(UNSURE[path]);

    // Still true beside the failure of the next attempt.
    await page.route('**/confirm', (route) => route.abort(), { times: 1 });
    await use(page, path);
    await expect(alert(page)).toHaveText('The server could not be reached. Check your connection.');
    await expect(unsure).toHaveText(UNSURE[path]);
    await use(page, path);
    await expect(heading(page, title)).toBeHidden();
    await expect(heading(page, NO_LINK)).toHaveCount(0);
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
      await expect(accountMenu(other)).toBeVisible();
    });
    await rebuilt(() => signOut(other));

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
    await expectFingerSize(verify(page));
    await page.route(CONFIRM, (route) => route.abort(), { times: 1 });
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(alert(page)).toBeVisible();
    await expect(verify(page)).toBeFocused();
    await check();
    await page.keyboard.press('Enter');
    await expect(heading(page, 'Email verified')).toBeFocused();
    await check();
    await expectFingerSize(proceed(page));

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
