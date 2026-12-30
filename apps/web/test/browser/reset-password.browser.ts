// Asking for a link that sets a new password, and using it, against the real API, worker and mail
// server. What the page of the link shares with the verification is tested there.
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, type Route, test } from '@playwright/test';
import { messagesTo } from '../../../api/test/support/mailpit';
import { type Account, clientAddress, emailedLink, tokenOf, verifiedAccount } from './accounts';
import { expectFingerSize } from './finger-size';
import { settled } from './accessible';
import { printed, webOrigin } from './stack';

test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': clientAddress() });
});

const CONFIRM = '**/api/auth/password-reset/confirm';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const heading = (page: Page, name: string) => page.getByRole('heading', { name, level: 1 });
const field = (page: Page, label: string) => page.getByLabel(label, { exact: true });
const alert = (page: Page) => page.getByRole('main').getByRole('alert');
const SENT =
  'If an account with a password uses this address, an email with the link is on its way.';
const NEW_PASSWORD = 'fake-password-after-the-reset';
const TOO_SHORT = '12 to 128 characters. Use 12 to 128 characters.';

async function ask(page: Page, email: string): Promise<void> {
  await field(page, 'Email').fill(email);
  await button(page, 'Send link').click();
}

/** Asks for a link on the page and returns the one the email holds. */
async function linkFor(page: Page, { email }: Account): Promise<string> {
  await page.goto(`${webOrigin()}/forgot-password`);
  await ask(page, email);
  await expect(page.getByText(SENT)).toBeVisible();
  return emailedLink(email, '/reset-password');
}

async function save(page: Page, password: string): Promise<void> {
  await field(page, 'New password').fill(password);
  await button(page, 'Save password').click();
}

async function signIn(page: Page, email: string, password: string): Promise<void> {
  await field(page, 'Email').fill(email);
  await field(page, 'Password').fill(password);
  await button(page, 'Sign in').click();
}

function refuse(route: Route, status: number, code: string, name: string | null = null) {
  const errors = [{ code, field: name, message: "the API's own text" }];
  return route.fulfill({ status, json: { data: null, errors, code, status } });
}

test('sets a new password, which signs in while the old one does not', async ({
  page,
  context,
  browser,
}) => {
  const account = await verifiedAccount('Person A');
  // Signed in on two devices, one of them this browser's other tab.
  const elsewhere = await browser.newContext({
    extraHTTPHeaders: { 'X-Forwarded-For': clientAddress() },
  });
  const tabs = [await context.newPage(), await elsewhere.newPage()];
  const link = await linkFor(page, account);
  for (const tab of tabs) {
    await tab.goto(`${webOrigin()}/sign-in`);
    await signIn(tab, account.email, account.password);
    await expect(tab.getByText(account.name)).toBeVisible();
  }

  const sent: string[] = [];
  page.on('request', (request) => {
    void request.allHeaders().then((headers) => {
      sent.push(JSON.stringify([request.url(), headers]));
    });
  });
  const written: string[] = [];
  page.on('console', (message) => written.push(message.text()));
  const me = page.waitForResponse('**/api/me');
  await page.goto(link);
  expect((await me).status()).toBe(200);
  await save(page, NEW_PASSWORD);
  // Stays when the API then says that this browser's session has ended, which builds the page again.
  await expect(heading(page, 'Password changed')).toBeFocused();
  await expect(page.getByText('Sign in with your new password.')).toBeVisible();

  // Both other pages leave the account when the person comes back to them.
  for (const tab of tabs) {
    await tab.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(heading(tab, 'Sign in')).toBeVisible();
    await expect(tab.getByText(account.name)).toHaveCount(0);
  }
  await expect(heading(page, 'Password changed')).toBeVisible();

  await page.getByRole('link', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(`${webOrigin()}/sign-in`);
  await signIn(page, account.email, account.password);
  await expect(alert(page)).toHaveText('The email address or the password is not correct.');
  await signIn(page, account.email, NEW_PASSWORD);
  await expect(page.getByText(account.name)).toBeVisible();

  const kept = await page.evaluate(() =>
    JSON.stringify([
      Object.entries(localStorage),
      Object.entries(sessionStorage),
      location.href,
      history.state,
    ]),
  );
  for (const secret of [NEW_PASSWORD, tokenOf(link)]) {
    for (const text of [kept, ...sent, ...written, printed()]) {
      expect(text.includes(secret)).toBe(false);
    }
  }
  await elsewhere.close();
});

test('leads a person without a session to the sign-in page', async ({ page }) => {
  const account = await verifiedAccount();
  await page.goto(await linkFor(page, account));
  await save(page, NEW_PASSWORD);
  await expect(heading(page, 'Password changed')).toBeFocused();
  const cookies = await page.context().cookies();
  expect(cookies).toEqual([]);
  await page.getByRole('link', { name: 'Sign in' }).click();
  await expect(heading(page, 'Sign in')).toBeFocused();
});

test('leads on when the password is saved and the answer is lost', async ({ page }) => {
  const account = await verifiedAccount('Person A');
  const link = await linkFor(page, account);
  await page.goto(`${webOrigin()}/sign-in`);
  await signIn(page, account.email, account.password);
  await expect(page.getByText(account.name)).toBeVisible();
  const me = page.waitForResponse('**/api/me');
  await page.goto(link);
  await me;
  const saved = Promise.withResolvers<undefined>();
  await page.route(CONFIRM, async (route) => {
    // Never answered: the end of the session cuts it off.
    await route.fetch();
    saved.resolve(undefined);
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await save(page, NEW_PASSWORD);
  await saved.promise;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const unsure = page.getByRole('main').getByRole('status');
  await expect(unsure).toContainText('your new password may be saved already');
  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme });
    // The open page follows the device, and its colors fade.
    await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
    await settled(page);
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  }
  await expectFingerSize(unsure.getByRole('link', { name: 'Sign in' }));
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

  await expect(heading(page, 'Choose a new password')).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(heading(page, 'Sign in')).toBeFocused();
  await signIn(page, account.email, NEW_PASSWORD);
  await expect(page.getByText(account.name)).toBeVisible();
});

test('says the same for an address with an account and one without', async ({ page }) => {
  const account = await verifiedAccount();
  const unknown = `unknown-${account.email}`;
  const texts: string[] = [];
  for (const email of [unknown, account.email]) {
    await page.goto(`${webOrigin()}/forgot-password`);
    const answered = page.waitForResponse('**/api/auth/password-reset');
    await ask(page, email);
    expect((await answered).status()).toBe(202);
    await expect(page.getByRole('status').filter({ hasText: SENT })).toBeVisible();
    texts.push(await page.getByRole('main').innerText());
  }
  expect(texts[0]).toBe(texts[1]);
  // Asked for later, so the unknown address would have its email by now.
  await emailedLink(account.email, '/reset-password');
  expect(await messagesTo(unknown)).toHaveLength(0);
});

test('shows the result of the last request only', async ({ page }) => {
  const REQUEST = '**/api/auth/password-reset';
  const { email } = await verifiedAccount();
  await page.goto(`${webOrigin()}/forgot-password`);
  await page.route(REQUEST, (route) => route.abort(), { times: 1 });
  await ask(page, email);
  await expect(alert(page)).toHaveText('The server could not be reached. Check your connection.');
  await expect(page.locator(':focus')).toHaveText(/could not be reached/);
  await expect(page.getByText(SENT)).toHaveCount(0);

  // The API's own limit: 5 emails per address in an hour.
  for (let request = 0; request < 5; request += 1) {
    const answered = page.waitForResponse(REQUEST);
    await button(page, 'Send link').click();
    expect((await answered).status()).toBe(202);
    await expect(page.getByText(SENT)).toBeVisible();
    await expect(alert(page)).toHaveCount(0);
  }
  await button(page, 'Send link').click();
  await expect(alert(page)).toHaveText(/^Too many attempts\. Try again in (60|59) minutes\.$/);
  await expect(page.getByText(SENT)).toHaveCount(0);

  await ask(page, `other-${email}`);
  await expect(page.getByText(SENT)).toBeVisible();
  await ask(page, 'no address');
  await expect(field(page, 'Email')).toHaveAccessibleDescription('Enter a valid email address.');
  await expect(field(page, 'Email')).toBeFocused();
  await expect(page.getByText(SENT)).toHaveCount(0);
});

test('can be tried again with the same link after a refused password and a failure', async ({
  page,
}) => {
  await page.goto(await linkFor(page, await verifiedAccount()));
  let requests = 0;
  page.on('request', (request) => {
    if (request.url().endsWith('/confirm')) requests += 1;
  });
  await expect(field(page, 'New password')).toHaveAccessibleDescription('12 to 128 characters.');
  await save(page, 'fake-short');
  await expect(field(page, 'New password')).toHaveAccessibleDescription(TOO_SHORT);
  await expect(field(page, 'New password')).toBeFocused();
  expect(requests).toBe(0);

  // The page checks by the same rules, so the real API does not refuse what it sends.
  await page.route(CONFIRM, (route) => refuse(route, 400, 'VALIDATION_ERROR', 'body.newPassword'), {
    times: 1,
  });
  await save(page, NEW_PASSWORD);
  await expect(field(page, 'New password')).toHaveAccessibleDescription(TOO_SHORT);
  await page.route(CONFIRM, (route) => route.abort(), { times: 1 });
  await button(page, 'Save password').click();
  await expect(alert(page)).toHaveText('The server could not be reached. Check your connection.');
  await expect(page.locator(':focus')).toHaveText(/could not be reached/);
  // Without an answer the password may be saved.
  await expect(page.getByRole('main').getByRole('status')).toContainText('may be saved already');
  await expect(field(page, 'New password')).toHaveValue(NEW_PASSWORD);

  const released = Promise.withResolvers<undefined>();
  await page.route(CONFIRM, async (route) => {
    await released.promise;
    await route.continue();
  });
  requests = 0;
  await button(page, 'Save password').dblclick();
  await field(page, 'New password').press('Enter');
  released.resolve(undefined);
  await expect(heading(page, 'Password changed')).toBeVisible();
  expect(requests).toBe(1);
});

test('puts no password and no token in the address when the browser sends the form', async ({
  page,
}) => {
  const token = 'A'.repeat(43);
  await page.goto(`${webOrigin()}/reset-password#token=${token}`);
  await field(page, 'New password').fill(NEW_PASSWORD);
  const sent = page.waitForRequest((request) => request.isNavigationRequest());
  // As a browser does before React hears the submit.
  await page.locator('form').evaluate((form: HTMLFormElement) => {
    form.submit();
  });
  expect((await sent).method()).toBe('POST');
  expect((await sent).url()).toBe(`${webOrigin()}/reset-password`);
  expect((await sent).postData()).not.toContain(token);
  await expect(heading(page, 'This link does not work')).toBeVisible();
  expect(printed().includes(NEW_PASSWORD)).toBe(false);
});

test('works with a password manager', async ({ page }) => {
  await page.goto(`${webOrigin()}/reset-password#token=${'A'.repeat(43)}`);
  await expect(field(page, 'New password')).toHaveAttribute('autocomplete', 'new-password');
  await expect(field(page, 'New password')).toHaveAttribute('type', 'password');
  await page.goto(`${webOrigin()}/forgot-password`);
  await expect(field(page, 'Email')).toHaveAttribute('autocomplete', 'username');
  await expect(field(page, 'Email')).toHaveAttribute('type', 'email');
});

for (const scheme of ['dark', 'light'] as const) {
  test(`is accessible, by keyboard and on a phone: ${scheme}`, async ({ page }) => {
    const account = await verifiedAccount();
    await page.emulateMedia({ colorScheme: scheme });
    const check = async () => {
      // A change of page leaves the title empty for a moment, which axe would report.
      await expect(page).toHaveTitle(/ · Workaholyx$/);
      expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
        page.viewportSize()?.width,
      );
    };
    const tall = async (...targets: ReturnType<typeof field>[]) => {
      for (const target of targets) await expectFingerSize(target);
    };
    await page.goto(`${webOrigin()}/sign-in`);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('link', { name: 'Forgot your password?' }).press('Enter');
    await expect(heading(page, 'Reset your password')).toBeFocused();
    await check();
    await tall(
      field(page, 'Email'),
      button(page, 'Send link'),
      page.getByRole('link', { name: 'Back to sign in' }),
    );
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(field(page, 'Email')).toHaveAttribute('aria-invalid', 'true');
    await check();
    await page.keyboard.type(account.email);
    await page.keyboard.press('Enter');
    await expect(page.getByText(SENT)).toBeVisible();
    await check();

    await page.goto(await emailedLink(account.email, '/reset-password'));
    await expect(heading(page, 'Choose a new password')).toBeFocused();
    await expect(field(page, 'New password')).toBeVisible();
    await check();
    await tall(field(page, 'New password'), button(page, 'Save password'));
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(field(page, 'New password')).toHaveAttribute('aria-invalid', 'true');
    await check();
    await page.setViewportSize({ width: 1280, height: 720 });
    await check();
    await page.keyboard.type(NEW_PASSWORD);
    await page.keyboard.press('Enter');
    await expect(heading(page, 'Password changed')).toBeFocused();
    await check();

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${webOrigin()}/reset-password`);
    await expect(heading(page, 'This link does not work')).toBeFocused();
    await check();
    await tall(
      page.getByRole('link', { name: 'Request a new link' }),
      page.getByRole('link', { name: 'Sign in' }),
    );
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(heading(page, 'Reset your password')).toBeFocused();
  });
}
