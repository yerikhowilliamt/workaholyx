// Signing in and up with Google. Google and the API's answers to its tokens are stand-ins, see
// google-stand-in.ts; the sessions that follow are real.
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { accountMenu, openAccountMenu, signOut } from './account-menu';
import { type Account, clientAddress, registeredAccount, verifiedAccount } from './accounts';
import { expectAccessible } from './accessible';
import { expectFingerSize } from './finger-size';
import {
  answer,
  chooseAccount,
  choosePerson,
  expectedOptions,
  expectNoGoogle,
  expectNoSideScroll,
  googleButton,
  googleOptions,
  ID_TOKEN,
  openPopup,
  refuse,
  sessionOf,
  withGoogle,
} from './google-stand-in';
import { googleWebOrigin, printed, webOrigin } from './stack';

test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': clientAddress() });
});

const GOOGLE = '**/api/auth/google';
const ME = '**/api/me';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const heading = (page: Page, name: string) => page.getByRole('heading', { name, level: 1 });
const email = (page: Page) => page.getByLabel('Email', { exact: true });
const password = (page: Page) => page.getByLabel('Password', { exact: true });
const alert = (page: Page) => page.getByRole('main').getByRole('alert');

async function open(page: Page, path: string): Promise<void> {
  await page.goto(`${googleWebOrigin()}${path}`);
}

async function submit(page: Page, account: Account, typed = account.password): Promise<void> {
  await email(page).fill(account.email);
  await password(page).fill(typed);
  await button(page, 'Sign in').click();
}

/** The API's answer to every token: a session of `account`. Returns the bodies it was sent. */
async function acceptAs(context: BrowserContext, account: Account, status = 200) {
  const bodies: unknown[] = [];
  await context.route(GOOGLE, async (route) => {
    bodies.push(route.request().postDataJSON());
    await route.fulfill({
      status,
      json: { ...(await sessionOf(context, account)), status },
    });
  });
  return bodies;
}

/** Every document this tab loads from now on. */
function documentsOf(page: Page): string[] {
  const paths: string[] = [];
  page.on('request', (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      const { pathname, search } = new URL(request.url());
      paths.push(pathname + search);
    }
  });
  return paths;
}

/** The person comes back to this tab; resolves when it has read /me again. */
async function focusTab(page: Page): Promise<void> {
  const answered = page.waitForResponse(ME);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await (await answered).finished();
}

for (const path of ['/sign-in', '/register']) {
  test(`shows and asks nothing of Google without a client ID: ${path}`, async ({ page }) => {
    const elsewhere: string[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).hostname !== 'localhost') elsewhere.push(request.url());
    });
    const documents = documentsOf(page);
    await page.goto(`${webOrigin()}${path}`);
    await expect(password(page)).toBeVisible();
    await expect(page.getByRole('main')).not.toContainText(/google/i);
    await page.waitForLoadState('networkidle');
    expect(elsewhere).toEqual([]);
    expect(documents).toEqual([path]);
  });
}

test('signs in with Google, sends the token once and tells the other tabs', async ({
  page,
  context,
}) => {
  const account = await verifiedAccount('Person A');
  const google = await withGoogle(context);
  const bodies = await acceptAs(context, account);
  const other = await context.newPage();
  await open(other, '/sign-in');
  await expect(googleButton(other)).toBeVisible();
  const violations: string[] = [];
  page.on('console', (message) => {
    if (/content.security.policy/i.test(message.text())) violations.push(message.text());
  });

  await open(page, '/sign-in?next=%2Fsettings');
  await expect(googleButton(page)).toHaveText('Google: signin_with');
  await expect(googleButton(page)).toHaveCSS('height', '40px');
  await expect(googleButton(page)).toHaveCSS('cursor', 'pointer');
  await expect(page.frameLocator('iframe').getByRole('heading', { name: 'G' })).toBeVisible();
  expect(await googleOptions(page)).toEqual(expectedOptions('signin_with'));
  await chooseAccount(page);

  await expect(page).toHaveURL(`${googleWebOrigin()}/settings`);
  await expect(page.getByText(account.name)).toBeVisible();
  await expect(other.getByText(account.name)).toBeVisible();
  await expect(heading(page, 'Settings')).toBeFocused();
  expect(bodies).toEqual([{ idToken: ID_TOKEN }]);
  expect(violations).toEqual([]);
  expect(google.leaks).toEqual([]);
  expect(new Set(google.asked)).toEqual(new Set(['client', 'style', 'status', 'button', 'select']));
  // Our origin, and never the path or where the person was going.
  expect(new Set(google.referrers)).toEqual(new Set([`${googleWebOrigin()}/`]));
  for (const tab of [page, other]) await expectNoGoogle(tab);
});

for (const verified of [true, false]) {
  test(`signs up with Google, ${verified ? '' : 'not '}verified`, async ({ page, context }) => {
    const account = verified ? await verifiedAccount() : await registeredAccount();
    await withGoogle(context);
    const bodies = await acceptAs(context, account, 201);
    await open(page, '/register');
    await expect(googleButton(page)).toHaveText('Google: signup_with');
    await chooseAccount(page);
    await expect(page).toHaveURL(`${googleWebOrigin()}${verified ? '/' : '/check-email'}`);
    await expect(heading(page, verified ? 'Welcome' : 'Check your email')).toBeFocused();
    await expectNoGoogle(page);
    expect(bodies).toHaveLength(1);
  });
}

test('loads the sign-in page once more when the router led there, before its form shows', async ({
  page,
  context,
}) => {
  const account = await verifiedAccount();
  const google = await withGoogle(context);
  await acceptAs(context, account);
  const documents = documentsOf(page);
  // Where a field was on the page, even for a moment.
  const fieldsAt: string[] = [];
  await page.exposeFunction('reportField', (path: string) => fieldsAt.push(path));
  await page.addInitScript(() => {
    const loaded = location.pathname;
    const observer = new MutationObserver(() => {
      if (document.querySelector('input') === null) return;
      observer.disconnect();
      (window as unknown as { reportField(path: string): void }).reportField(loaded);
    });
    observer.observe(document, { subtree: true, childList: true });
  });
  await open(page, '/settings');

  await expect(googleButton(page)).toBeVisible();
  await expect(password(page)).toBeVisible();
  expect(documents).toEqual(['/settings', '/sign-in?next=%2Fsettings']);
  expect(fieldsAt).toEqual(['/sign-in']);

  // Through the history and back from the page cache, the document stays the same one.
  await page.getByRole('link', { name: 'Create an account' }).click();
  await expect(googleButton(page)).toHaveText('Google: signup_with');
  await page.getByRole('link', { name: 'Sign in' }).click();
  await expect(googleButton(page)).toHaveText('Google: signin_with');
  await page.goBack();
  await expect(googleButton(page)).toHaveText('Google: signup_with');
  await page.goBack();
  await expect(googleButton(page)).toHaveText('Google: signin_with');
  await page.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })),
  );
  await expect(googleButton(page)).toBeVisible();
  expect(documents).toHaveLength(2);

  // `next` is still there.
  await chooseAccount(page);
  await expect(page).toHaveURL(`${googleWebOrigin()}/settings`);
  expect(google.leaks).toEqual([]);
});

test('shows an account only in a document of its own', async ({ page, context }) => {
  const account = await verifiedAccount('Person A');
  await withGoogle(context);
  // Where the account was on the page, by the address its document was loaded at.
  const shownIn = new Set<string>();
  await page.exposeFunction('reportAccount', (path: string) => shownIn.add(path));
  await page.addInitScript((name) => {
    const loaded = location.pathname;
    new MutationObserver(() => {
      if (
        document.querySelector('[aria-label^="Account menu"]') ||
        document.documentElement.textContent.includes(name)
      ) {
        (window as unknown as { reportAccount(path: string): void }).reportAccount(loaded);
      }
    }).observe(document, { subtree: true, childList: true, characterData: true });
  }, account.name);
  const documents = documentsOf(page);
  await open(page, '/sign-in?next=%2Fsettings%3Ffrom%3Dlink');
  await submit(page, account);
  await expect(page).toHaveURL(`${googleWebOrigin()}/settings?from=link`);
  await expect(heading(page, 'Settings')).toBeFocused();
  await expect(accountMenu(page)).toBeVisible();
  expect(documents).toEqual(['/sign-in?next=%2Fsettings%3Ffrom%3Dlink', '/settings?from=link']);
  expect([...shownIn]).toEqual(['/settings']);
  await expectNoGoogle(page);

  // Not again in the new document, and a page without an account needs none.
  await page.getByRole('link', { name: 'Workaholyx' }).click();
  await expect(heading(page, 'Welcome')).toBeFocused();
  await signOut(page);
  await page.getByRole('link', { name: 'Forgot your password?' }).click();
  await expect(heading(page, 'Reset your password')).toBeFocused();
  expect(documents).toHaveLength(2);
});

test('leaves no sign-in page behind for the back button', async ({ page, context }) => {
  const account = await verifiedAccount();
  await withGoogle(context);
  const before = `${webOrigin()}/no-such-page`;
  await page.goto(before);
  await open(page, '/sign-in');
  await submit(page, account);
  await expect(page).toHaveURL(`${googleWebOrigin()}/`);
  await expect(accountMenu(page)).toBeVisible();
  // The sign-in page would lead straight back to the home page.
  await page.goBack();
  await expect(page).toHaveURL(before);
});

test('loads no page for the sake of Google without a client ID', async ({ page, context }) => {
  const account = await verifiedAccount();
  const documents = documentsOf(page);
  await page.goto(`${webOrigin()}/sign-in`);
  await submit(page, account);
  await expect(heading(page, 'Welcome')).toBeFocused();
  expect(documents).toEqual(['/sign-in']);
  // The 404 of Google's page, whose link the router follows.
  await page.goto(`${webOrigin()}/settings/google`);
  await page.getByRole('link', { name: 'Go to the start page' }).click();
  await expect(heading(page, 'Welcome')).toBeFocused();
  expect(documents).toEqual(['/sign-in', '/settings/google']);
  await context.clearCookies();
});

test('fits a small screen, also when it gets smaller', async ({ page, context }) => {
  await withGoogle(context);
  await page.setViewportSize({ width: 1280, height: 800 });
  await open(page, '/sign-in');
  await expect(googleButton(page)).toBeVisible();
  for (const width of [320, 844, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expectNoSideScroll(page, width);
    const button = (await googleButton(page).boundingBox()) ?? { x: 0, width: 0 };
    const field = (await email(page).boundingBox()) ?? { x: 0, width: 0 };
    expect(button.x + button.width / 2).toBeCloseTo(field.x + field.width / 2, 0);
    // Inside the card's padding, as the field is.
    expect(button.width).toBeLessThanOrEqual(field.width);
  }
});

test('asks before it loads the page again after a sign-out, and loses nothing before', async ({
  page,
  context,
}) => {
  const account = await verifiedAccount();
  const google = await withGoogle(context);
  await sessionOf(context, account);
  await open(page, '/settings');
  // A password change whose answer never arrives is remembered by this document.
  const answered = Promise.withResolvers<number>();
  const changed = 'fake-new-password';
  await page.route(
    '**/api/me/password',
    async (route) => {
      answered.resolve((await route.fetch()).status());
    },
    { times: 1 },
  );
  await page.getByLabel('Current password', { exact: true }).fill(account.password);
  await page.getByLabel('New password', { exact: true }).fill(changed);
  await button(page, 'Change password').click();
  expect(await answered.promise).toBe(204);
  const documents = documentsOf(page);
  await signOut(page);
  await expect(button(page, 'Continue with Google')).toBeVisible();
  await submit(page, account, changed);
  await (await openAccountMenu(page)).getByRole('menuitem', { name: 'Settings' }).click();
  await expect(page.getByText(/^The result of an earlier request was not shown/)).toBeVisible();
  expect(documents).toEqual([]);
  expect(google.asked).toEqual([]);

  await signOut(page);
  await button(page, 'Continue with Google').click();
  await expect(googleButton(page)).toBeVisible();
  expect(documents).toEqual(['/sign-in']);
});

for (const [code, status, text] of [
  [
    'EMAIL_ALREADY_REGISTERED',
    409,
    'An account with this email address already exists. Sign in with your password first, then link Google in the settings.',
  ],
  ['INVALID_CREDENTIALS', 401, 'Google could not confirm who you are. Please try again.'],
  [
    'NOT_FOUND',
    404,
    'Google sign-in is not available right now. Use your email address and password.',
  ],
  ['INTERNAL_ERROR', 500, 'Something went wrong. Please try again.'],
  ['RATE_LIMITED', 429, 'Too many attempts. Try again in 60 minutes.'],
] as const) {
  test(`says why Google did not sign the person in: ${code}`, async ({ page, context }) => {
    const account = await verifiedAccount();
    await withGoogle(context);
    await page.route(GOOGLE, (route) => refuse(route, status, code));
    for (const path of ['/register', '/sign-in']) {
      await open(page, path);
      await expect(googleButton(page)).toBeVisible();
      await googleButton(page).focus();
      await answer(page);
      await expect(alert(page)).toHaveText(text);
      await expect(page.locator('[data-form-error]')).toBeFocused();
    }
    // Only the last result shows, whichever way it came.
    await submit(page, account, 'fake-wrong-password');
    await expect(alert(page)).toHaveText('The email address or the password is not correct.');
    await googleButton(page).focus();
    await answer(page);
    await expect(alert(page)).toHaveText(text);
    await expect(page.locator('[data-form-error]')).toBeFocused();
    await submit(page, account);
    await expect(page).toHaveURL(`${googleWebOrigin()}/`);
  });
}

test('sends one token for two answers at once, and none beside a password', async ({
  page,
  context,
}) => {
  const account = await verifiedAccount();
  await withGoogle(context);
  let tokens = 0;
  const released = Promise.withResolvers<undefined>();
  await page.route(GOOGLE, async (route) => {
    tokens += 1;
    await released.promise;
    await refuse(route, 401, 'INVALID_CREDENTIALS');
  });
  await open(page, '/sign-in');
  await expect(googleButton(page)).toBeVisible();
  await answer(page, 2);
  await expect(button(page, 'Sign in')).toHaveAttribute('aria-busy', 'true');
  await answer(page);
  released.resolve(undefined);
  await expect(alert(page)).toBeVisible();
  expect(tokens).toBe(1);

  const login = Promise.withResolvers<undefined>();
  await page.route('**/api/auth/login', async (route) => {
    await login.promise;
    await route.continue();
  });
  await submit(page, account);
  await expect(button(page, 'Sign in')).toHaveAttribute('aria-busy', 'true');
  await answer(page);
  login.resolve(undefined);
  await expect(page).toHaveURL(`${googleWebOrigin()}/`);
  expect(tokens).toBe(1);
});

test('drops an answer of Google that comes too late', async ({ page, context }) => {
  const [a, b] = [await verifiedAccount('Person A'), await verifiedAccount('Person B')];
  await withGoogle(context);
  const bodies = await acceptAs(context, a);

  // The person has left the page.
  await open(page, '/sign-in');
  let popup = await openPopup(page);
  await page.getByRole('link', { name: 'Forgot your password?' }).click();
  await expect(heading(page, 'Reset your password')).toBeVisible();
  await choosePerson(popup);
  await focusTab(page);
  await expect(heading(page, 'Reset your password')).toBeVisible();

  // Somebody signed in in another tab.
  await open(page, '/sign-in');
  popup = await openPopup(page);
  const other = await context.newPage();
  await open(other, '/sign-in');
  await submit(other, b);
  await expect(page.getByText(b.name)).toBeVisible();
  await choosePerson(popup);
  await focusTab(page);
  await expect(page.getByText(b.name)).toBeVisible();
  expect(bodies).toEqual([]);
});

test('keeps the password form usable when Google does not load', async ({ page, context }) => {
  const account = await verifiedAccount();
  let loads = false;
  await withGoogle(context, { scriptLoads: () => loads });
  await open(page, '/sign-in');
  const failed =
    'Google could not be loaded. Use your email address and password, or reload the page to try again.';
  await expect(page.getByText(failed)).toBeVisible();
  await expectAccessible(page);
  // Another page of the same document tries again.
  loads = true;
  await page.getByRole('link', { name: 'Create an account' }).click();
  await expect(googleButton(page)).toBeVisible();
  loads = false;
  await open(page, '/sign-in');
  await expect(page.getByText(failed)).toBeVisible();
  await submit(page, account);
  await expect(page).toHaveURL(`${googleWebOrigin()}/`);
});

test('keeps the ID token to itself', async ({ page, context }) => {
  const account = await verifiedAccount();
  await withGoogle(context);
  await acceptAs(context, account);
  const seen: string[] = [];
  page.on('console', (message) => seen.push(message.text()));
  page.on('request', (request) => seen.push(request.url()));
  await open(page, '/sign-in');
  await chooseAccount(page);
  await expect(accountMenu(page)).toBeVisible();
  seen.push(
    printed(),
    await page.evaluate(() =>
      JSON.stringify([
        Object.entries(localStorage),
        Object.entries(sessionStorage),
        document.cookie,
        location.href,
        history.state,
        document.documentElement.outerHTML,
      ]),
    ),
  );
  expect(seen.some((text) => text.includes(ID_TOKEN))).toBe(false);
});

for (const scheme of ['dark', 'light'] as const) {
  test(`is accessible, by keyboard and on a phone: ${scheme}`, async ({ page, context }) => {
    await withGoogle(context);
    await sessionOf(context, await verifiedAccount());
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, '/');
    await signOut(page);
    await expect(button(page, 'Continue with Google')).toBeVisible();
    await expectAccessible(page);
    await expectFingerSize(button(page, 'Continue with Google'));
    await button(page, 'Sign in').focus();
    await page.keyboard.press('Tab');
    await expect(button(page, 'Continue with Google')).toBeFocused();
    await page.keyboard.press('Enter');

    await expect(googleButton(page)).toBeVisible();
    await expectAccessible(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await button(page, 'Sign in').focus();
    await page.keyboard.press('Tab');
    await expect(googleButton(page)).toBeFocused();
  });
}
