// Signing in and out, and who sees which page. The accounts are made by direct calls to the API;
// every step under test goes through the page. Where the real API cannot give an answer on
// demand, the test writes it and says so.
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, type Route, test } from '@playwright/test';
import { CLIENT_VERSION, CLIENT_VERSION_HEADER } from '@workaholyx/contracts';
import { accountMenu, expectSignOutError, signOut } from './account-menu';
import { type Account, clientAddress, registeredAccount, verifiedAccount } from './accounts';
import { expectFingerSize } from './finger-size';
import { webOrigin } from './stack';

test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': clientAddress() });
});

const LOGIN = '**/api/auth/login';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const heading = (page: Page, name: string) => page.getByRole('heading', { name, level: 1 });
const email = (page: Page) => page.getByLabel('Email', { exact: true });
const password = (page: Page) => page.getByLabel('Password', { exact: true });
const alert = (page: Page) => page.getByRole('main').getByRole('alert');

async function open(page: Page, path: string): Promise<void> {
  await page.goto(`${webOrigin()}${path}`);
}

async function submit(page: Page, account: Pick<Account, 'email' | 'password'>): Promise<void> {
  await email(page).fill(account.email);
  await password(page).fill(account.password);
  await button(page, 'Sign in').click();
}

/** Signs in on the sign-in page and waits for the page that follows. */
async function signIn(page: Page, account: Account, landsOn: string): Promise<void> {
  await open(page, '/sign-in');
  await submit(page, account);
  await expect(page).toHaveURL(`${webOrigin()}${landsOn}`);
}

function refuse(route: Route, status: number, code: string, field: string | null = null) {
  const errors = [{ code, field, message: "the API's own text" }];
  return route.fulfill({ status, json: { data: null, errors, code, status } });
}

/** Tells, from the next load of a page on, whether `text` was on it even for a moment. */
async function watchFor(page: Page, text: string): Promise<() => boolean> {
  let seen = false;
  await page.exposeFunction('reportSeen', () => {
    seen = true;
  });
  await page.addInitScript((wanted) => {
    new MutationObserver(() => {
      if (document.documentElement.textContent.includes(wanted)) {
        (window as unknown as { reportSeen(): void }).reportSeen();
      }
    }).observe(document, { subtree: true, childList: true, characterData: true });
  }, text);
  return () => seen;
}

test('signs in and out, and shows nothing of the account after it, with the back button too', async ({
  page,
}) => {
  const account = await verifiedAccount('Person A');
  await signIn(page, account, '/');
  await expect(page.getByText(account.name)).toBeVisible();
  await expect(heading(page, 'Welcome')).toBeFocused();

  // Two entries of the account's page in the history, with another page between them.
  await open(page, '/no-such-page');
  await open(page, '/');
  await signOut(page);
  await expect(heading(page, 'Sign in')).toBeFocused();
  await expect(page.getByText(account.name)).toBeHidden();
  await expect(page).toHaveTitle('Sign in · Workaholyx');

  const seen = await watchFor(page, account.name);
  await page.goBack();
  await expect(heading(page, 'Page not found')).toBeVisible();
  await page.goBack();
  await expect(button(page, 'Sign in')).toBeVisible();
  expect(seen()).toBe(false);
});

for (const [path, ended] of [
  ['/', false],
  ['/settings', false],
  // The session is gone before the sign-out, so the API answers it with a 401.
  ['/settings', true],
] as const) {
  test(`does not keep the address after a sign-out: ${path}${ended ? ', by a 401' : ''}`, async ({
    page,
    context,
  }) => {
    const account = await verifiedAccount();
    await signIn(page, account, '/');
    await open(page, path);
    await expect(accountMenu(page)).toBeVisible();
    if (ended) await context.clearCookies();
    const answered = page.waitForResponse('**/api/auth/logout');
    await signOut(page);
    expect((await answered).status()).toBe(ended ? 401 : 204);
    await expect(heading(page, 'Sign in')).toBeVisible();
    await expect(page).toHaveURL(`${webOrigin()}/sign-in`);
    await submit(page, account);
    await expect(page).toHaveURL(`${webOrigin()}/`);
  });
}

test('keeps the address in no tab after a sign-out in one', async ({ page, context }) => {
  const [a, b] = [await verifiedAccount('Person A'), await verifiedAccount('Person B')];
  await signIn(page, a, '/');
  const other = await context.newPage();
  for (const tab of [page, other]) {
    await open(tab, '/settings');
    await expect(button(tab, 'Change password')).toBeVisible();
  }
  await signOut(other);
  for (const tab of [page, other]) {
    await expect(heading(tab, 'Sign in')).toBeVisible();
    await expect(tab).toHaveURL(`${webOrigin()}/sign-in`);
  }
  // The next person gets the home page in both, not where A was.
  await submit(other, b);
  for (const tab of [page, other]) {
    await expect(tab.getByText(b.name)).toBeVisible();
    await expect(tab).toHaveURL(`${webOrigin()}/`);
  }
});

// The app's own 404 page has the account menu, but is for everyone. This server has no client ID.
for (const where of ['here', 'in another tab'] as const) {
  test(`leaves the 404 page after a sign-out ${where}`, async ({ page, context }) => {
    await signIn(page, await verifiedAccount(), '/');
    await open(page, '/settings/google');
    await expect(heading(page, 'Page not found')).toBeVisible();
    await expect(accountMenu(page)).toBeVisible();
    if (where === 'here') await signOut(page);
    else {
      const other = await context.newPage();
      await open(other, '/');
      await signOut(other);
    }
    await expect(heading(page, 'Sign in')).toBeVisible();
    await expect(page).toHaveURL(`${webOrigin()}/sign-in`);
  });
}

for (const who of ['nobody was signed in', 'the session ended by itself'] as const) {
  test(`stays on the 404 page when ${who}`, async ({ page, context }) => {
    if (who === 'the session ended by itself') await signIn(page, await verifiedAccount(), '/');
    await open(page, '/settings/google');
    if (who === 'the session ended by itself') {
      await expect(accountMenu(page)).toBeVisible();
      await context.clearCookies();
    }
    // Twice: the first answer has been shown by the time the second one is here.
    for (let read = 0; read < 2; read += 1) {
      const answered = page.waitForResponse('**/api/me');
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      expect((await answered).status()).toBe(401);
    }
    await expect(accountMenu(page)).toHaveCount(0);
    await expect(heading(page, 'Page not found')).toBeVisible();
    await expect(page).toHaveURL(`${webOrigin()}/settings/google`);
  });
}

// The API has ended the session, but its answer has not reached the tab that asked for it.
test('forgets the address when another tab tells about its sign-out late', async ({
  page,
  context,
}) => {
  await signIn(page, await verifiedAccount(), '/');
  const other = await context.newPage();
  await open(other, '/');
  await expect(accountMenu(other)).toBeVisible();
  await open(page, '/settings');
  await expect(button(page, 'Change password')).toBeVisible();
  const [ended, released] = [
    Promise.withResolvers<undefined>(),
    Promise.withResolvers<undefined>(),
  ];
  await other.route('**/api/auth/logout', async (route) => {
    const response = await route.fetch();
    ended.resolve(undefined);
    await released.promise;
    await route.fulfill({ response });
  });
  await signOut(other);
  await ended.promise;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page).toHaveURL(`${webOrigin()}/sign-in?next=%2Fsettings`);
  released.resolve(undefined);
  await expect(page).toHaveURL(`${webOrigin()}/sign-in`);
  await expect(button(page, 'Sign in')).toBeVisible();
});

// The 404 page of an unknown address has no navigation.
test('leaves the 404 page of an unknown address after a sign-out in another tab', async ({
  page,
  context,
}) => {
  const other = await context.newPage();
  await open(page, '/no-such-page');
  await signIn(other, await verifiedAccount(), '/');
  // Nobody was signed in when it was opened: a sign-in elsewhere leaves it as it is.
  await expect(heading(page, 'Page not found')).toBeVisible();
  await expect(page).toHaveURL(`${webOrigin()}/no-such-page`);
  await signOut(other);
  await expect(heading(page, 'Sign in')).toBeVisible();
  await expect(page).toHaveURL(`${webOrigin()}/sign-in`);
});

test('stays on the 404 page of an unknown address when nobody was signed in', async ({ page }) => {
  await open(page, '/no-such-page');
  // Twice: the first answer has been shown by the time the second one is here.
  for (let read = 0; read < 2; read += 1) {
    const answered = page.waitForResponse('**/api/me');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    expect((await answered).status()).toBe(401);
  }
  await expect(heading(page, 'Page not found')).toBeVisible();
  await expect(page).toHaveURL(`${webOrigin()}/no-such-page`);
});

test('signs out in every tab when the answer of the sign-out is lost', async ({
  page,
  context,
}) => {
  await signIn(page, await verifiedAccount(), '/');
  const other = await context.newPage();
  for (const tab of [page, other]) {
    await open(tab, '/settings');
    await expect(button(tab, 'Change password')).toBeVisible();
  }
  await page.route('**/api/auth/logout', async (route) => {
    expect((await route.fetch()).status()).toBe(204);
    await route.abort();
  });
  await signOut(page);
  for (const tab of [page, other]) {
    await expect(heading(tab, 'Sign in')).toBeVisible();
    await expect(tab).toHaveURL(`${webOrigin()}/sign-in`);
  }
});

test('comes back to the page after a sign-out that failed and a session that ended by itself', async ({
  page,
  context,
}) => {
  await signIn(page, await verifiedAccount(), '/');
  await open(page, '/settings');
  await page.route('**/api/auth/logout', (route) => route.abort());
  await signOut(page);
  await expectSignOutError(page, /could not be reached/);
  for (const status of [200, 401]) {
    if (status === 401) await context.clearCookies();
    const answered = page.waitForResponse('**/api/me');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    const answer = await answered;
    expect(answer.status()).toBe(status);
    await answer.finished();
  }
  await expect(page).toHaveURL(`${webOrigin()}/sign-in?next=%2Fsettings`);
});

test('comes back to the page after a session that ended by itself', async ({ page, context }) => {
  const account = await verifiedAccount();
  await signIn(page, account, '/');
  await open(page, '/settings');
  await expect(button(page, 'Change password')).toBeVisible();
  await context.clearCookies();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page).toHaveURL(`${webOrigin()}/sign-in?next=%2Fsettings`);
  await submit(page, account);
  await expect(page).toHaveURL(`${webOrigin()}/settings`);
  await expect(button(page, 'Change password')).toBeVisible();
});

// Every cell of the table that says who sees which page.
const PAGES = {
  '/sign-in': 'Sign in',
  '/register': 'Create an account',
  '/forgot-password': 'Reset your password',
  '/check-email': 'Check your email',
  '/': 'Welcome',
  '/settings': 'Settings',
} as const;
const CELLS = [
  ['signed out', '/sign-in', '/sign-in', '/sign-in'],
  ['signed out', '/register', '/register', '/register'],
  ['signed out', '/forgot-password', '/forgot-password', '/forgot-password'],
  ['signed out', '/check-email', '/sign-in', '/sign-in'],
  ['signed out', '/', '/sign-in', '/sign-in?next=%2F'],
  ['signed out', '/settings', '/sign-in', '/sign-in?next=%2Fsettings'],
  ['unverified', '/sign-in', '/check-email', '/check-email'],
  ['unverified', '/register', '/check-email', '/check-email'],
  ['unverified', '/forgot-password', '/check-email', '/check-email'],
  ['unverified', '/check-email', '/check-email', '/check-email'],
  ['unverified', '/', '/check-email', '/check-email'],
  ['unverified', '/settings', '/check-email', '/check-email'],
  ['verified', '/sign-in', '/', '/'],
  ['verified', '/register', '/', '/'],
  ['verified', '/forgot-password', '/', '/'],
  ['verified', '/check-email', '/', '/'],
  ['verified', '/', '/', '/'],
  ['verified', '/settings', '/settings', '/settings'],
] as const;
for (const [who, path, shown, url] of CELLS) {
  test(`opens ${path} as a person who is ${who}: ${shown}`, async ({ page }) => {
    if (who === 'unverified') await signIn(page, await registeredAccount(), '/check-email');
    if (who === 'verified') await signIn(page, await verifiedAccount(), '/');
    await open(page, path);
    await expect(page).toHaveURL(`${webOrigin()}${url}`);
    await expect(heading(page, PAGES[shown])).toBeVisible();
    // What only that page holds, once it knows who is there.
    const own: Partial<Record<string, string>> = {
      '/sign-in': 'Sign in',
      '/register': 'Create account',
      '/forgot-password': 'Send link',
      '/check-email': 'Sign out',
      '/settings': 'Change password',
    };
    const control = own[shown];
    await expect(control === undefined ? accountMenu(page) : button(page, control)).toBeVisible();
  });
}

// Not even for the moment until the other page has come.
for (const [what, path, landsOn, text] of [
  ['the home page to a person who is unverified', '/', '/check-email', 'Person A'],
  ['the sign-in form to a person who is signed in', '/sign-in', '/', 'New here?'],
] as const) {
  test(`never shows ${what}`, async ({ page }) => {
    const account =
      landsOn === '/' ? await verifiedAccount('Person A') : await registeredAccount('Person A');
    const own = landsOn === '/' ? accountMenu(page) : button(page, 'Sign out');
    await signIn(page, account, landsOn);
    await expect(own).toBeVisible();
    const seen = await watchFor(page, text);
    await open(page, path);
    await expect(page).toHaveURL(`${webOrigin()}${landsOn}`);
    await expect(own).toBeVisible();
    expect(seen()).toBe(false);
  });
}

test('sends no form and no account in the HTML of the server', async ({ page }) => {
  const account = await verifiedAccount('Person A');
  await signIn(page, account, '/');
  // With the session cookie of the browser.
  for (const path of Object.keys(PAGES)) {
    const html = await (await page.request.get(`${webOrigin()}${path}`)).text();
    expect(html).toContain('</html>');
    // A form that shows before React runs would be sent by the browser itself: the page loads
    // again without an answer, and what was typed is gone.
    expect(html).not.toContain('<form');
    expect(html).not.toContain(account.name);
    expect(html).not.toContain(account.email);
  }
});

test('says one thing for a wrong password and an unknown address', async ({ page }) => {
  const printed: string[] = [];
  page.on('console', (message) => printed.push(message.text()));
  const account = await registeredAccount();
  const wrong = 'fake-wrong-password';
  await open(page, '/sign-in');
  for (const address of [account.email, `unknown-${account.email}`]) {
    await submit(page, { email: address, password: wrong });
    await expect(alert(page)).toHaveText('The email address or the password is not correct.');
    await expect(page.locator(':focus')).toHaveText(
      'The email address or the password is not correct.',
    );
    // Nothing points at one of the two, and what was typed stays.
    await expect(page.locator('[aria-invalid]')).toHaveCount(0);
    await expect(email(page)).toHaveValue(address);
  }

  const kept = await page.evaluate(() =>
    JSON.stringify([
      Object.entries(localStorage),
      Object.entries(sessionStorage),
      location.href,
      history.state,
    ]),
  );
  for (const secret of [account.email, wrong]) {
    expect(kept).not.toContain(secret);
    expect(printed.join('\n')).not.toContain(secret);
  }
});

test('says how long to wait after too many attempts', async ({ page }) => {
  const account = { ...(await registeredAccount()), password: 'fake-wrong-password' };
  // The API's own limit: 10 sign-ins per email address in 10 minutes.
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const answer = await page.request.post(`${webOrigin()}/api/auth/login`, {
      headers: { [CLIENT_VERSION_HEADER]: String(CLIENT_VERSION), Origin: webOrigin() },
      data: { email: account.email, password: account.password },
    });
    expect(answer.status()).toBe(401);
  }
  await open(page, '/sign-in');
  await submit(page, account);
  await expect(alert(page)).toHaveText(/^Too many attempts\. Try again in (10|9) minutes\.$/);
});

test('says that a new password is needed', async ({ page }) => {
  // The API answers this only for an account from a restored backup, so the answer is written here.
  await page.route(LOGIN, (route) => refuse(route, 403, 'PASSWORD_RESET_REQUIRED'));
  await open(page, '/sign-in');
  await submit(page, { email: 'someone@workaholyx.invalid', password: 'fake-password' });
  await expect(alert(page)).toContainText('You need to set a new password before you can sign in.');
  await alert(page).getByRole('link', { name: 'Set a new password' }).click();
  await expect(page).toHaveURL(`${webOrigin()}/forgot-password`);
  await expect(heading(page, 'Reset your password')).toBeFocused();
  await page.getByRole('link', { name: 'Back to sign in' }).click();
  // Without an error too.
  await page.getByRole('link', { name: 'Forgot your password?' }).click();
  await expect(heading(page, 'Reset your password')).toBeFocused();
});

test('sends nothing while a field is not valid, and points at every such field', async ({
  page,
}) => {
  let requests = 0;
  await page.route(LOGIN, (route) => {
    requests += 1;
    return route.abort();
  });
  await open(page, '/sign-in');
  await email(page).fill('no address');
  await button(page, 'Sign in').click();
  await expect(email(page)).toHaveAccessibleDescription('Enter a valid email address.');
  await expect(email(page)).toHaveAttribute('aria-invalid', 'true');
  await expect(email(page)).toBeFocused();
  await expect(password(page)).toHaveAccessibleDescription('Enter your password.');
  await expect(alert(page)).toHaveCount(0);

  await email(page).fill('someone@workaholyx.invalid');
  await button(page, 'Sign in').click();
  await expect(password(page)).toBeFocused();
  await expect(email(page)).not.toHaveAttribute('aria-invalid');
  expect(requests).toBe(0);
});

test("shows the API's refusal of a field at that field", async ({ page }) => {
  // The page checks by the same rules, so the real API does not refuse what it sends.
  await page.route(LOGIN, (route) => refuse(route, 400, 'VALIDATION_ERROR', 'body.email'));
  await open(page, '/sign-in');
  await submit(page, { email: 'someone@workaholyx.invalid', password: 'fake-password' });
  await expect(email(page)).toHaveAccessibleDescription('Enter a valid email address.');
  await expect(email(page)).toBeFocused();
  await expect(password(page)).not.toHaveAttribute('aria-invalid');
  await expect(page.getByText("the API's own text")).toHaveCount(0);
});

test('sends one request for a double click and Enter', async ({ page }) => {
  const account = await verifiedAccount();
  const released = Promise.withResolvers<undefined>();
  let requests = 0;
  await page.route(LOGIN, async (route) => {
    requests += 1;
    await released.promise;
    await route.continue();
  });
  await open(page, '/sign-in');
  await email(page).fill(account.email);
  await password(page).fill(account.password);
  await button(page, 'Sign in').dblclick();
  await expect(button(page, 'Sign in')).toHaveAttribute('aria-busy', 'true');
  await password(page).press('Enter');
  await button(page, 'Sign in').press('Enter');
  released.resolve(undefined);
  await expect(page.getByText(account.name)).toBeVisible();
  expect(requests).toBe(1);
});

test('returns to the page that asked for the sign-in', async ({ page }) => {
  const account = await verifiedAccount();
  await open(page, `/sign-in?next=${encodeURIComponent('/design-system?from=sign-in')}`);
  await submit(page, account);
  await expect(page).toHaveURL(`${webOrigin()}/design-system?from=sign-in`);
});

test('returns to a page of this site only', async ({ page }) => {
  await signIn(page, await verifiedAccount(), '/');
  for (const next of [
    'https://evil.example/',
    '//evil.example/',
    '/\\evil.example/',
    '/\t/evil.example/',
    '/..//evil.example/',
    '%2F%2Fevil.example/',
    '/%2F%2Fevil.example/',
    'javascript:document.title="run"',
  ]) {
    await open(page, `/sign-in?next=${encodeURIComponent(next)}`);
    await expect(page.getByText('Test User')).toBeVisible();
    expect(page.url(), next).toBe(`${webOrigin()}/`);
    await expect(page).toHaveTitle('Workaholyx');
  }
});

test('never leaves a person who has signed in on the sign-in page', async ({ page }) => {
  const account = await verifiedAccount();
  for (const next of ['/sign-in', '/sign-in/', '/./sign-in', '/sign-in?next=%2Fsign-in']) {
    const path = `/sign-in?next=${encodeURIComponent(next)}`;
    await open(page, path);
    await submit(page, account);
    await expect(page.getByText(account.name), next).toBeVisible();
    expect(page.url(), next).toBe(`${webOrigin()}/`);
    // The same link, opened while signed in.
    await open(page, path);
    await expect(page.getByText(account.name), next).toBeVisible();
    expect(page.url(), next).toBe(`${webOrigin()}/`);
    await signOut(page);
    await expect(button(page, 'Sign in')).toBeVisible();
  }
});

for (const path of ['/sign-in', '/register']) {
  test(`puts nothing typed in the address when the browser sends the form: ${path}`, async ({
    page,
  }) => {
    await open(page, path);
    await email(page).fill('someone@workaholyx.invalid');
    await password(page).fill('fake-password');
    const sent = page.waitForRequest((request) => request.isNavigationRequest());
    // As a browser does before React hears the submit.
    await page.locator('form').evaluate((form: HTMLFormElement) => {
      form.submit();
    });
    expect((await sent).method()).toBe('POST');
    expect((await sent).url()).toBe(`${webOrigin()}${path}`);
  });
}

test('a sign-in overtaken by one in another tab ends without an error', async ({
  page,
  context,
}) => {
  const [a, b] = [await verifiedAccount('Person A'), await verifiedAccount('Person B')];
  const arrived = Promise.withResolvers<undefined>();
  const released = Promise.withResolvers<undefined>();
  await open(page, '/sign-in');
  // Never reaches the API, so that B's session is the only one.
  await page.route(LOGIN, async (route) => {
    arrived.resolve(undefined);
    await released.promise;
    await route.abort().catch(() => undefined);
  });
  await submit(page, a);
  await arrived.promise;

  const other = await context.newPage();
  await signIn(other, b, '/');
  await expect(page.getByText(b.name)).toBeVisible();
  released.resolve(undefined);
  await expect(alert(page)).toHaveCount(0);
  await expect(page.getByText(a.name)).toHaveCount(0);
});

test('works with a password manager', async ({ page }) => {
  await open(page, '/sign-in');
  await expect(email(page)).toHaveAttribute('autocomplete', 'username');
  await expect(email(page)).toHaveAttribute('type', 'email');
  await expect(password(page)).toHaveAttribute('autocomplete', 'current-password');
  await expect(password(page)).toHaveAttribute('type', 'password');
  for (const field of [email(page), password(page)]) {
    const pasted = await field.evaluate((input) =>
      input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true })),
    );
    expect(pasted).toBe(true);
  }
});

for (const scheme of ['dark', 'light'] as const) {
  test(`is accessible, by keyboard and on a phone: ${scheme}`, async ({ page }) => {
    const account = await verifiedAccount();
    await page.emulateMedia({ colorScheme: scheme });
    const check = async () => {
      expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    };
    await open(page, '/sign-in');
    await expect(button(page, 'Sign in')).toBeVisible();
    await check();

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(heading(page, 'Sign in')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(email(page)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(password(page)).toHaveAttribute('aria-invalid', 'true');
    await check();
    for (const target of [
      email(page),
      password(page),
      button(page, 'Sign in'),
      page.getByRole('link', { name: 'Forgot your password?' }),
      page.getByRole('link', { name: 'Create an account' }),
    ]) {
      await expectFingerSize(target);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

    await expect(email(page)).toBeFocused();
    await page.keyboard.type(account.email);
    await page.keyboard.press('Tab');
    await page.keyboard.type('fake-wrong-password');
    await page.keyboard.press('Enter');
    await expect(alert(page)).toBeVisible();
    await check();

    // The focus is on the error, above the fields.
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await expect(password(page)).toBeFocused();
    await password(page).selectText();
    await page.keyboard.type(account.password);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Space');
    await expect(page).toHaveURL(`${webOrigin()}/`);
    await expect(accountMenu(page)).toBeVisible();
    await check();
    await expect(heading(page, 'Welcome')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(accountMenu(page)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menuitem', { name: 'Settings' })).toBeFocused();
    await page.keyboard.press('End');
    await expect(page.getByRole('menuitem', { name: 'Sign out' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(heading(page, 'Sign in')).toBeFocused();
  });
}
