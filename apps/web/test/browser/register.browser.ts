// Registration and the page that waits for the verified email, against the real API, worker and
// mail server.
import { randomBytes } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { CLIENT_VERSION, CLIENT_VERSION_HEADER } from '@workaholyx/contracts';
import { messagesTo } from '../../../api/test/support/mailpit';
import { type Account, clientAddress, emailedToken, registeredAccount } from './accounts';
import { webOrigin } from './stack';

test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': clientAddress() });
});

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const heading = (page: Page, name: string) => page.getByRole('heading', { name, level: 1 });
const field = (page: Page, label: string) => page.getByLabel(label, { exact: true });
const alert = (page: Page) => page.getByRole('main').getByRole('alert');
const SENT = 'A new email is on its way.';

const newAccount = (): Account => ({
  name: 'Person A',
  email: `web-${randomBytes(8).toString('hex')}@workaholyx.invalid`,
  password: `fake-password-${randomBytes(8).toString('hex')}`,
});

async function register(page: Page, account: Account): Promise<void> {
  await page.goto(`${webOrigin()}/register`);
  await field(page, 'Name').fill(account.name);
  await field(page, 'Email').fill(account.email);
  await field(page, 'Password').fill(account.password);
  await button(page, 'Create account').click();
}

/** Opens the link of the email on another device: this browser hears nothing of it. */
async function verifyElsewhere(page: Page, { email }: Account): Promise<void> {
  const token = await emailedToken(email, '/verify-email');
  const answer = await page.request.post(`${webOrigin()}/api/auth/email-verification/confirm`, {
    headers: { [CLIENT_VERSION_HEADER]: String(CLIENT_VERSION), Origin: webOrigin() },
    data: { token },
  });
  expect(answer.status()).toBe(204);
}

test('registers, resends the email and signs out', async ({ page }) => {
  const printed: string[] = [];
  page.on('console', (message) => printed.push(message.text()));
  const account = newAccount();
  await register(page, account);
  await expect(page).toHaveURL(`${webOrigin()}/check-email`);
  await expect(heading(page, 'Check your email')).toBeFocused();
  await expect(page).toHaveTitle('Check your email · Workaholyx');
  await expect(page.getByText(account.email)).toBeVisible();
  const received = async () => (await messagesTo(account.email)).length;
  await expect.poll(received, { timeout: 15_000 }).toBe(1);

  await expect(page.getByText(SENT)).toBeHidden();
  await button(page, 'Send a new email').click();
  await expect(page.getByRole('status').filter({ hasText: SENT })).toBeVisible();
  await expect.poll(received, { timeout: 15_000 }).toBe(2);

  const kept = await page.evaluate(() =>
    JSON.stringify([
      Object.entries(localStorage),
      Object.entries(sessionStorage),
      location.href,
      history.state,
    ]),
  );
  for (const secret of [account.email, account.password]) {
    expect(kept).not.toContain(secret);
    expect(printed.join('\n')).not.toContain(secret);
  }

  await button(page, 'Sign out').click();
  await expect(page).toHaveURL(`${webOrigin()}/sign-in`);
  await expect(heading(page, 'Sign in')).toBeFocused();
  await expect(page.getByText(account.email)).toHaveCount(0);

  // The account is a real one: it signs in, and still waits for its email.
  await field(page, 'Email').fill(account.email);
  await field(page, 'Password').fill(account.password);
  await button(page, 'Sign in').click();
  await expect(page).toHaveURL(`${webOrigin()}/check-email`);
});

test('says that the address has an account already', async ({ page }) => {
  const { email } = await registeredAccount();
  await register(page, { ...newAccount(), email });
  await expect(alert(page)).toHaveText('An account with this email address already exists.');
  await expect(page.locator(':focus')).toHaveText(/already exists/);
  await expect(field(page, 'Name')).toHaveValue('Person A');
});

test('states the rule of a new password and sends nothing that breaks one', async ({ page }) => {
  let requests = 0;
  await page.route('**/api/auth/register', (route) => {
    requests += 1;
    return route.abort();
  });
  await page.goto(`${webOrigin()}/register`);
  await expect(field(page, 'Password')).toHaveAccessibleDescription('12 to 128 characters.');

  await register(page, { name: ' ', email: 'no address', password: 'fake-secret' });
  await expect(field(page, 'Name')).toHaveAccessibleDescription(
    'Enter your name, at most 100 characters.',
  );
  await expect(field(page, 'Name')).toBeFocused();
  await expect(field(page, 'Email')).toHaveAccessibleDescription('Enter a valid email address.');
  await expect(field(page, 'Password')).toHaveAccessibleDescription(
    '12 to 128 characters. Use 12 to 128 characters.',
  );
  expect(requests).toBe(0);
});

test('moves on when the address was verified on another device', async ({ page }) => {
  const account = newAccount();
  await register(page, account);
  await expect(button(page, 'Send a new email')).toBeVisible();
  await verifyElsewhere(page, account);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page).toHaveURL(`${webOrigin()}/`);
  await expect(page.getByText(account.name)).toBeVisible();
});

test('moves on when the API says that the address is verified already', async ({ page }) => {
  const account = newAccount();
  await register(page, account);
  await expect(button(page, 'Send a new email')).toBeVisible();
  await verifyElsewhere(page, account);
  await button(page, 'Send a new email').click();
  await expect(page).toHaveURL(`${webOrigin()}/`);
  await expect(page.getByText(account.name)).toBeVisible();
});

test('says how long to wait after too many emails', async ({ page }) => {
  await register(page, newAccount());
  // The API's own limit: 5 emails per account in an hour.
  for (let email = 0; email < 5; email += 1) {
    const answered = page.waitForResponse('**/api/me/email-verification');
    await button(page, 'Send a new email').click();
    expect((await answered).status()).toBe(202);
    await expect(page.getByText(SENT)).toBeVisible();
  }
  await button(page, 'Send a new email').click();
  await expect(alert(page)).toHaveText(/^Too many attempts\. Try again in (60|59) minutes\.$/);
  await expect(page.getByText(SENT)).toBeHidden();
});

test('works with a password manager', async ({ page }) => {
  await page.goto(`${webOrigin()}/register`);
  await expect(field(page, 'Name')).toHaveAttribute('autocomplete', 'name');
  await expect(field(page, 'Email')).toHaveAttribute('autocomplete', 'username');
  await expect(field(page, 'Email')).toHaveAttribute('type', 'email');
  await expect(field(page, 'Password')).toHaveAttribute('autocomplete', 'new-password');
  await expect(field(page, 'Password')).toHaveAttribute('type', 'password');
  for (const label of ['Name', 'Email', 'Password']) {
    const pasted = await field(page, label).evaluate((input) =>
      input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true })),
    );
    expect(pasted).toBe(true);
  }
});

for (const scheme of ['dark', 'light'] as const) {
  test(`is accessible, by keyboard and on a phone: ${scheme}`, async ({ page }) => {
    // The longest address there can be must not widen the page.
    const long = `${'a'.repeat(64)}@${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(50)}.invalid`;
    const account = { ...newAccount(), email: `${randomBytes(4).toString('hex')}${long.slice(8)}` };
    await page.emulateMedia({ colorScheme: scheme });
    const check = async () => {
      expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
        page.viewportSize()?.width,
      );
    };
    await page.goto(`${webOrigin()}/sign-in`);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('link', { name: 'Create an account' }).press('Enter');
    await expect(heading(page, 'Create an account')).toBeFocused();
    await check();
    for (const target of [
      field(page, 'Name'),
      field(page, 'Email'),
      field(page, 'Password'),
      button(page, 'Create account'),
      page.getByRole('link', { name: 'Sign in' }),
    ]) {
      expect((await target.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    }

    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(field(page, 'Name')).toHaveAttribute('aria-invalid', 'true');
    await check();
    await page.keyboard.type(account.name);
    await page.keyboard.press('Tab');
    await page.keyboard.type(account.email);
    await page.keyboard.press('Tab');
    await page.keyboard.type(account.password);
    await page.keyboard.press('Enter');

    await expect(heading(page, 'Check your email')).toBeFocused();
    await expect(page.getByText(account.email)).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(button(page, 'Send a new email')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByText(SENT)).toBeVisible();
    await check();
    for (const name of ['Send a new email', 'Sign out']) {
      expect((await button(page, name).boundingBox())?.height).toBeGreaterThanOrEqual(44);
    }
    await page.setViewportSize({ width: 1280, height: 720 });
    await check();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(heading(page, 'Sign in')).toBeFocused();
  });
}
