// Linking Google on the settings pages. Google and the API's answers to the three Google routes
// are stand-ins (google-stand-in.ts); the accounts, the sessions and what `/me` says are real.
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { accountMenu, openAccountMenu, signOut } from './account-menu';
import {
  type Account,
  clientAddress,
  linkGoogle,
  registeredAccount,
  verifiedAccount,
} from './accounts';
import { expectAccessible } from './accessible';
import { expectFingerSize } from './finger-size';
import {
  answer,
  chooseAccount,
  endSession,
  expectedOptions,
  expectNoGoogle,
  expectNoSideScroll,
  googleButton,
  googleOptions,
  ID_TOKEN,
  refuse,
  sessionOf,
  withGoogle,
} from './google-stand-in';
import { googleWebOrigin, printed, webOrigin } from './stack';

test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': clientAddress() });
});

const START = '**/api/me/google-link/start';
const LINK = '**/api/me/google-link';
const ME = '**/api/me';
const NONCE = 'fake-link-nonce-0123456789012345678901234ab';
const LINKED = 'Google is linked. You can now sign in with it.';
const UNKNOWN =
  'The result was not shown, so Google may be linked already. Start again to make sure.';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const heading = (page: Page, name: string) => page.getByRole('heading', { name, level: 1 });
const main = (page: Page) => page.getByRole('main');
const alert = (page: Page) => main(page).getByRole('alert');
const status = (page: Page) => main(page).getByRole('status');

const nonce = { data: { nonce: NONCE, expiresAt: '2030-01-01T00:00:00.000Z' } };

/** What the API sent back for the last link: the account is linked and has a new session. */
async function linkAs(context: BrowserContext, account: Account) {
  await linkGoogle(account);
  return sessionOf(context, account);
}

/** Signed in as `account`, with Google and the API's `start` standing by. */
async function prepare(context: BrowserContext, account: Account) {
  const google = await withGoogle(context);
  const starts: string[] = [];
  await context.route(START, async (route) => {
    starts.push(route.request().method());
    await route.fulfill({ json: { ...nonce, errors: null, code: 'OK', status: 200 } });
  });
  await sessionOf(context, account);
  return { google, starts };
}

async function open(page: Page, path = '/settings/google'): Promise<void> {
  await page.goto(`${googleWebOrigin()}${path}`);
}

async function openGoogle(page: Page): Promise<void> {
  await open(page);
  await button(page, 'Continue').click();
  await expect(googleButton(page)).toBeVisible();
}

const focus = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('focus')));

test('links Google with the nonce of the API, and offers no way back', async ({
  page,
  context,
}) => {
  const account = await verifiedAccount('Person A');
  const { google, starts } = await prepare(context, account);
  const bodies: unknown[] = [];
  await page.route(LINK, async (route) => {
    bodies.push(route.request().postDataJSON());
    await route.fulfill({ json: await linkAs(context, account) });
  });
  const seen: string[] = [];
  page.on('console', (message) => seen.push(message.text()));
  page.on('request', (request) => seen.push(request.url()));

  await open(page, '/settings');
  await page.getByRole('link', { name: 'Link a Google account' }).click();
  await expect(heading(page, 'Link Google')).toBeFocused();
  await expect(page).toHaveTitle('Link Google · Workaholyx');
  await expect(main(page)).toContainText(
    `The Google account you choose will open the account of ${account.name} (${account.email}). A link cannot be removed later.`,
  );
  // Nothing is asked before the click.
  expect([starts, google.asked]).toEqual([[], []]);
  await button(page, 'Continue').click();
  await expect(googleButton(page)).toHaveText('Google: continue_with');
  await expect(main(page).locator('[tabindex="-1"]').last()).toBeFocused();
  expect(await googleOptions(page)).toEqual(expectedOptions('continue_with', NONCE));
  await chooseAccount(page);

  await expect(status(page)).toHaveText(LINKED);
  await expect(main(page).locator('[tabindex="-1"]').last()).toBeFocused();
  await expect(googleButton(page)).toHaveCount(0);
  expect(starts).toEqual(['POST']);
  expect(bodies).toEqual([{ idToken: ID_TOKEN }]);

  seen.push(
    printed(),
    await page.evaluate(() =>
      JSON.stringify([
        Object.entries(localStorage),
        Object.entries(sessionStorage),
        location.href,
        history.state,
        document.documentElement.outerHTML,
      ]),
    ),
  );
  for (const secret of [ID_TOKEN, NONCE]) {
    expect(seen.some((text) => text.includes(secret))).toBe(false);
  }

  await page.getByRole('link', { name: 'Back to the settings' }).click();
  await expect(heading(page, 'Settings')).toBeFocused();
  await expect(main(page)).toContainText('Google is linked. You can sign in with it.');
  // The only controls: no way to unlink, and none to link another one.
  await expect(main(page).getByRole('button')).toHaveText(['Change password']);
  await expect(main(page).getByRole('link')).toHaveCount(0);
  await open(page);
  await expect(main(page).getByRole('button')).toHaveCount(0);
  await expect(main(page).getByRole('link')).toHaveText(['Back to the settings']);
  expect(google.leaks).toEqual([]);
});

test('leaves the document of Google by a link, the menu and the back button', async ({
  page,
  context,
}) => {
  await prepare(context, await verifiedAccount());
  const documents: string[] = [];
  page.on('request', (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      documents.push(new URL(request.url()).pathname);
    }
  });
  // Where the settings of the account were on the page, even for a moment.
  const settingsIn = new Set<string>();
  await page.exposeFunction('reportSettings', (path: string) => settingsIn.add(path));
  await page.addInitScript(() => {
    const loaded = location.pathname;
    new MutationObserver(() => {
      if (document.querySelector('input[type="password"]') === null) return;
      (window as unknown as { reportSettings(path: string): void }).reportSettings(loaded);
    }).observe(document, { subtree: true, childList: true });
  });
  const leave = async (how: () => Promise<unknown>, title: string, path: string) => {
    documents.length = 0;
    await how();
    await expect(heading(page, title)).toBeFocused();
    await expect(page).toHaveURL(`${googleWebOrigin()}${path}`);
    await expect(accountMenu(page)).toBeVisible();
    await expectNoGoogle(page);
    expect(documents.filter((address) => address === path).length).toBeLessThanOrEqual(1);
  };
  await openGoogle(page);
  await leave(() => page.getByRole('link', { name: 'Workaholyx' }).click(), 'Welcome', '/');
  expect(documents).toEqual(['/']);
  // Back on the page of Google in the other document: it asks for a load of its own.
  await page.goBack();
  await expect(heading(page, 'Link Google')).toBeVisible();
  await expect(button(page, 'Continue')).toBeVisible();
  await page.goForward();
  await expect(heading(page, 'Welcome')).toBeVisible();

  await openGoogle(page);
  await leave(
    async () => (await openAccountMenu(page)).getByRole('menuitem', { name: 'Settings' }).click(),
    'Settings',
    '/settings',
  );
  await expect(page.getByLabel('Current password', { exact: true })).toBeVisible();
  expect(documents).toEqual(['/settings']);
  expect([...settingsIn]).toEqual(['/settings']);
  await page.getByRole('link', { name: 'Link a Google account' }).click();
  await button(page, 'Continue').click();
  await expect(googleButton(page)).toBeVisible();
  await leave(() => page.goBack(), 'Settings', '/settings');
});

test('signs out for good while Google is being linked', async ({ page, context }) => {
  const account = await verifiedAccount('Person A');
  await prepare(context, account);
  const other = await context.newPage();
  await open(other, '/');
  await expect(other.getByText(account.name)).toBeVisible();
  await openGoogle(page);
  const [asked, released] = [
    Promise.withResolvers<undefined>(),
    Promise.withResolvers<undefined>(),
  ];
  await page.route(LINK, async (route) => {
    // As the API does: the old session ends first, and the new cookie comes with the answer.
    await endSession(context);
    asked.resolve(undefined);
    await released.promise;
    await route.fulfill({ json: await linkAs(context, account) });
  });
  let logouts = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/auth/logout') logouts += 1;
  });
  await answer(page);
  await asked.promise;
  await signOut(page);
  const item = page.getByRole('menuitem', { name: 'Sign out' });
  await expect(item).toHaveAttribute('aria-busy', 'true');
  // Forced: Playwright waits for a disabled item, a person does not.
  await item.click({ force: true });
  expect(logouts).toBe(0);
  released.resolve(undefined);
  for (const tab of [page, other]) await expect(heading(tab, 'Sign in')).toBeVisible();
  expect(logouts).toBe(1);
  await expect(page).toHaveURL(`${googleWebOrigin()}/sign-in`);
  expect((await context.request.get(`${webOrigin()}/api/me`)).status()).toBe(401);
  await focus(page);
  await page.reload();
  await expect(heading(page, 'Sign in')).toBeVisible();
});

test('fits a small screen, also when it gets smaller', async ({ page, context }) => {
  await prepare(context, await verifiedAccount());
  await page.setViewportSize({ width: 1280, height: 800 });
  await openGoogle(page);
  for (const width of [320, 844, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expectNoSideScroll(page, width);
  }
});

for (const [code, httpStatus, text] of [
  ['TOKEN_INVALID', 400, 'This took too long. Please start again.'],
  ['GOOGLE_ACCOUNT_IN_USE', 409, 'This Google account is linked to another account.'],
  ['INVALID_CREDENTIALS', 401, 'Google could not confirm who you are. Please try again.'],
  ['NOT_FOUND', 404, 'Linking Google is not available right now.'],
] as const) {
  test(`says why Google was not linked: ${code}`, async ({ page, context }) => {
    const account = await verifiedAccount();
    const { starts } = await prepare(context, account);
    await page.route(LINK, (route) => refuse(route, httpStatus, code), { times: 1 });
    await openGoogle(page);
    await answer(page);
    await expect(alert(page)).toHaveText(text);
    await expect(googleButton(page)).toHaveCount(0);
    await page.route(LINK, async (route) =>
      route.fulfill({ json: await linkAs(context, account) }),
    );
    await button(page, 'Continue').click();
    await expect(googleButton(page)).toBeVisible();
    await expect(alert(page)).toHaveCount(0);
    await answer(page);
    await expect(status(page)).toHaveText(LINKED);
    expect(starts).toHaveLength(2);
  });
}

test('says how long to wait before another start', async ({ page, context }) => {
  await prepare(context, await verifiedAccount());
  await page.route(START, (route) => refuse(route, 429, 'RATE_LIMITED'));
  await open(page);
  await button(page, 'Continue').click();
  await expect(alert(page)).toHaveText('Too many attempts. Try again in 60 minutes.');
  await expect(button(page, 'Continue')).toBeVisible();
  await expect(googleButton(page)).toHaveCount(0);
});

for (const step of ['start', 'link'] as const) {
  test(`says that another tab has linked Google already: at the ${step}`, async ({
    page,
    context,
  }) => {
    const account = await verifiedAccount();
    await prepare(context, account);
    await open(page);
    await page.route(step === 'start' ? START : LINK, async (route) => {
      await linkGoogle(account);
      await refuse(route, 409, 'GOOGLE_ALREADY_LINKED');
    });
    await button(page, 'Continue').click();
    if (step === 'link') {
      await expect(googleButton(page)).toBeVisible();
      await answer(page);
    }
    await expect(alert(page)).toHaveText('Your account is already linked to a Google account.');
    await expect(status(page)).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Back to the settings' })).toBeVisible();
    await expect(main(page).getByRole('button')).toHaveCount(0);
  });
}

test('never links for another account than the one shown', async ({ page, context }) => {
  const [a, b] = [await verifiedAccount('Person A'), await verifiedAccount('Person B')];
  const { google, starts } = await prepare(context, a);
  let links = 0;
  await page.route(LINK, async (route) => {
    links += 1;
    await route.abort();
  });
  await open(page);
  await expect(main(page)).toContainText(a.email);
  // Somebody else signs in in this browser, and this tab has not heard of it.
  await sessionOf(context, b);
  await button(page, 'Continue').click();
  await expect(main(page)).toContainText(b.email);
  await expect(main(page)).not.toContainText(a.email);
  await expect(button(page, 'Continue')).toBeVisible();
  expect([starts.length, google.asked, links]).toEqual([1, [], 0]);
});

test('shows no button of Google while it is not known whose session it is', async ({
  page,
  context,
}) => {
  const account = await verifiedAccount();
  const { google } = await prepare(context, account);
  await open(page);
  await expect(button(page, 'Continue')).toBeVisible();
  await page.route(ME, (route) => route.abort());
  await button(page, 'Continue').click();
  await expect(alert(page)).toHaveText('The server could not be reached. Check your connection.');
  await expect(googleButton(page)).toHaveCount(0);
  expect(google.asked).toEqual([]);
  await page.unroute(ME);
  await button(page, 'Continue').click();
  await expect(googleButton(page)).toBeVisible();
});

test('stays signed in when the tabs get the focus while Google is being linked', async ({
  page,
  context,
}) => {
  const account = await verifiedAccount('Person A');
  await prepare(context, account);
  const other = await context.newPage();
  await open(other, '/');
  await expect(other.getByText(account.name)).toBeVisible();
  await openGoogle(page);

  // A read of /me that is under way when the link starts: it carries the old session.
  const [asked, late] = [Promise.withResolvers<undefined>(), Promise.withResolvers<undefined>()];
  await page.route(
    ME,
    async (route) => {
      asked.resolve(undefined);
      await late.promise;
      await refuse(route, 401, 'UNAUTHENTICATED').catch(() => undefined);
    },
    { times: 1 },
  );
  const [linked, released] = [
    Promise.withResolvers<undefined>(),
    Promise.withResolvers<undefined>(),
  ];
  await page.route(LINK, async (route) => {
    const json = await linkAs(context, account);
    linked.resolve(undefined);
    await released.promise;
    await route.fulfill({ json });
  });
  await focus(page);
  await asked.promise;
  await answer(page);
  await linked.promise;
  late.resolve(undefined);
  let reads = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/me') reads += 1;
  });
  await focus(page);
  await focus(page);

  // The other tab has met the end of the old session.
  await other.route(ME, (route) => refuse(route, 401, 'UNAUTHENTICATED'), { times: 1 });
  await focus(other);
  await expect(heading(other, 'Sign in')).toBeVisible();

  await expect(button(page, 'Continue')).toHaveAttribute('aria-busy', 'true');
  expect(reads).toBe(0);
  released.resolve(undefined);
  await expect(status(page)).toHaveText(LINKED);
  await expect(other.getByText(account.name)).toBeVisible();
  // Reads are no longer held back.
  const read = page.waitForResponse(ME);
  await focus(page);
  expect((await read).status()).toBe(200);
  await expect(status(page)).toHaveText(LINKED);
});

test('leaves the account when another tab changes it while Google is being linked', async ({
  page,
  context,
}) => {
  const [a, b] = [await verifiedAccount('Person A'), await verifiedAccount('Person B')];
  await prepare(context, a);
  await openGoogle(page);
  const asked = Promise.withResolvers<undefined>();
  await page.route(LINK, () => {
    asked.resolve(undefined);
  });
  await answer(page);
  await asked.promise;
  const other = await context.newPage();
  await open(other, '/');
  await signOut(other);
  await expect(heading(page, 'Sign in')).toBeVisible();
  await other.getByLabel('Email', { exact: true }).fill(b.email);
  await other.getByLabel('Password', { exact: true }).fill(b.password);
  await button(other, 'Sign in').click();
  await expect(other.getByText(b.name)).toBeVisible();
  // The page of A's link is not B's: the tab opens the home page, in a document of its own.
  await expect(main(page)).toContainText(b.name);
  await expect(page).toHaveURL(`${googleWebOrigin()}/`);
  await focus(page);
  await expect(main(page)).toContainText(b.name);
  await expect(status(page)).toHaveCount(0);
});

for (const [what, arrives, text] of [
  ['linked, by a 500', 'linked', LINKED],
  ['linked, without an answer', 'linked', LINKED],
  ['not linked', 'not', UNKNOWN],
  ['signed out', 'signed-out', null],
] as const) {
  test(`says what came of a link without an answer: ${what}`, async ({ page, context }) => {
    const account = await verifiedAccount();
    await prepare(context, account);
    await openGoogle(page);
    await page.route(LINK, async (route) => {
      if (arrives === 'linked') await linkAs(context, account);
      if (arrives === 'signed-out') await context.clearCookies();
      await (what === 'linked, by a 500' ? refuse(route, 500, 'INTERNAL_ERROR') : route.abort());
    });
    await answer(page);
    if (text === null) {
      await expect(heading(page, 'Sign in')).toBeVisible();
      return;
    }
    await expect((arrives === 'linked' ? status : alert)(page)).toHaveText(text);
    await expect((arrives === 'linked' ? alert : status)(page)).toHaveCount(0);
    await expect(button(page, 'Continue')).toHaveCount(arrives === 'linked' ? 0 : 1);
  });
}

test('works where the router led to the page without a load', async ({ page, context }) => {
  const account = await verifiedAccount();
  const { google, starts } = await prepare(context, account);
  await open(page, '/settings');
  await signOut(page);
  // The router writes this address when its page has arrived, over any written before.
  await expect(page).toHaveURL(`${googleWebOrigin()}/sign-in`);
  await page.evaluate(() => {
    history.replaceState(history.state, '', '/sign-in?next=%2Fsettings%2Fgoogle');
  });
  await page.getByLabel('Email', { exact: true }).fill(account.email);
  await page.getByLabel('Password', { exact: true }).fill(account.password);
  await button(page, 'Sign in').click();
  await expect(heading(page, 'Link Google')).toBeVisible();
  await Promise.all([page.waitForEvent('load'), button(page, 'Continue').click()]);
  expect([starts, google.asked]).toEqual([[], []]);
  await button(page, 'Continue').click();
  await expect(googleButton(page)).toBeVisible();
});

test('is there for verified people only, and only with a client ID', async ({ page, context }) => {
  await withGoogle(context);
  await open(page);
  await expect(page).toHaveURL(`${googleWebOrigin()}/sign-in?next=%2Fsettings%2Fgoogle`);
  await expect(googleButton(page)).toBeVisible();
  await sessionOf(context, await registeredAccount());
  await open(page);
  await expect(heading(page, 'Check your email')).toBeVisible();

  const account = await verifiedAccount();
  await sessionOf(context, account);
  expect((await page.goto(`${webOrigin()}/settings/google`))?.status()).toBe(404);
  await page.goto(`${webOrigin()}/settings`);
  await expect(button(page, 'Change password')).toBeVisible();
  await expect(main(page)).not.toContainText(/google/i);
  // An account that is linked says so, whatever this server is set to.
  await linkGoogle(account);
  await page.reload();
  await expect(main(page)).toContainText('Google is linked. You can sign in with it.');
});

for (const scheme of ['dark', 'light'] as const) {
  test(`is a 404 page like any other without a client ID: ${scheme}`, async ({ page, context }) => {
    await sessionOf(context, await verifiedAccount());
    await page.emulateMedia({ colorScheme: scheme });
    expect((await page.goto(`${webOrigin()}/settings/google`))?.status()).toBe(404);
    await expect(heading(page, 'Page not found')).toBeVisible();
    await expect(accountMenu(page)).toBeVisible();
    await expect(page.locator('main')).toHaveCount(1);
    await expect(page).toHaveTitle('Workaholyx');
    await expectAccessible(page);
  });
}

test('says so when Google does not load', async ({ page, context }) => {
  await prepare(context, await verifiedAccount());
  await context.route('https://accounts.google.com/gsi/client**', (route) => route.abort());
  await open(page);
  await button(page, 'Continue').click();
  await expect(status(page)).toHaveText(
    'Google could not be loaded. Reload the page to try again.',
  );
});

for (const scheme of ['dark', 'light'] as const) {
  test(`is accessible, by keyboard and on a phone: ${scheme}`, async ({ page, context }) => {
    const account = await verifiedAccount();
    await prepare(context, account);
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, '/settings');
    await expect(accountMenu(page)).toBeVisible();
    await expectAccessible(page);
    await expectFingerSize(page.getByRole('link', { name: 'Link a Google account' }));
    await button(page, 'Change password').focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(button(page, 'Continue')).toBeVisible();
    await expectAccessible(page);
    await expectFingerSize(button(page, 'Continue'));

    await button(page, 'Continue').focus();
    await page.keyboard.press('Enter');
    await expect(googleButton(page)).toBeVisible();
    await expectAccessible(page);
    await page.keyboard.press('Tab');
    await expect(googleButton(page)).toBeFocused();
    await page.route(LINK, (route) => refuse(route, 400, 'TOKEN_INVALID'), { times: 1 });
    await answer(page);
    await expect(alert(page)).toBeVisible();
    await expectAccessible(page);
    await page.route(LINK, async (route) =>
      route.fulfill({ json: await linkAs(context, account) }),
    );
    await button(page, 'Continue').click();
    await expect(googleButton(page)).toBeVisible();
    await answer(page);
    await expect(status(page)).toHaveText(LINKED);
    await expectAccessible(page);
    await expectFingerSize(page.getByRole('link', { name: 'Back to the settings' }));
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  });
}
