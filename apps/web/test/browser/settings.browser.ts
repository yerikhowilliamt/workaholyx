// The navigation bar, the account menu, the theme and the password on the settings page.
// Where the real API cannot give an answer on demand, the test writes or holds it and says so.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  type Route,
  test,
} from '@playwright/test';
import { CLIENT_VERSION, CLIENT_VERSION_HEADER } from '@workaholyx/contracts';
import { accountMenu, expectSignOutError, openAccountMenu, signOut } from './account-menu';
import {
  type Account,
  clientAddress,
  registeredAccount,
  removePassword,
  verifiedAccount,
} from './accounts';
import { expectFingerSize } from './finger-size';
import { expectAccessible, settled } from './accessible';
import { insertedOrganization } from './organizations';
import { initials } from '../../src/components/avatar';
import { webOrigin } from './stack';

test.use({ hasTouch: true });
test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': clientAddress() });
});

const PASSWORD = '**/api/me/password';
const LOGOUT = '**/api/auth/logout';
const ME = '**/api/me';
const NEW = 'fake-new-password';
const CHANGED = 'Your password is changed. Your other devices are signed out.';
const UNSURE =
  'The result of an earlier request was not shown, so your new password may be saved already. Enter it as your current password first. If it is refused and you do not know your password, sign out and reset it by email.';
const UNSURE_ADDED =
  'The result of an earlier request was not shown, so your password may be saved already. Save it again to make sure.';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const heading = (page: Page, name: string) => page.getByRole('heading', { name, level: 1 });
const current = (page: Page) => page.getByLabel('Current password', { exact: true });
const chosen = (page: Page) => page.getByLabel('New password', { exact: true });
const alert = (page: Page) => page.getByRole('main').getByRole('alert');
const status = (page: Page) => page.getByRole('main').getByRole('status');
const theme = (page: Page) => page.evaluate(() => document.documentElement.dataset.theme);

/** Signs in without the sign-in page; the status, because a password can be refused. */
async function login(context: BrowserContext, account: Account, password = account.password) {
  const answer = await context.request.post(`${webOrigin()}/api/auth/login`, {
    headers: { [CLIENT_VERSION_HEADER]: String(CLIENT_VERSION), Origin: webOrigin() },
    data: { email: account.email, password },
  });
  return answer.status();
}

async function openAs(page: Page, account: Account, path = '/settings'): Promise<void> {
  expect(await login(page.context(), account)).toBe(200);
  await page.goto(`${webOrigin()}${path}`);
  await expect(accountMenu(page)).toBeVisible();
}

async function change(page: Page, from: string, to: string): Promise<void> {
  await current(page).fill(from);
  await chosen(page).fill(to);
  await button(page, 'Change password').click();
}

/** The person comes back to this tab; resolves when it has read /me again. */
async function focusTab(page: Page): Promise<number> {
  const answered = page.waitForResponse(ME);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const answer = await answered;
  await answer.finished();
  return answer.status();
}

async function goHome(page: Page): Promise<void> {
  await page.getByRole('link', { name: 'Workaholyx' }).click();
  await expect(heading(page, 'Welcome')).toBeVisible();
}

async function goToSettings(page: Page): Promise<void> {
  await (await openAccountMenu(page)).getByRole('menuitem', { name: 'Settings' }).click();
  await expect(chosen(page)).toBeVisible();
}

/** The API never refuses a version and fails on no demand, so these answers are written here. */
function refuse(route: Route, status: number, code: string): Promise<void> {
  const errors = [{ code, field: null, message: 'x' }];
  return route.fulfill({
    status,
    ...(status === 429 && { headers: { 'Retry-After': '3600' } }),
    json: { data: null, errors, code, status },
  });
}

/** The API answers the next save, and the page gets that answer, or none, on `release`. */
async function delayAnswer(page: Page, lost = false) {
  const answered = Promise.withResolvers<number>();
  const release = Promise.withResolvers<undefined>();
  const done = Promise.withResolvers<undefined>();
  await page.route(
    PASSWORD,
    async (route) => {
      const response = await route.fetch();
      answered.resolve(response.status());
      await release.promise;
      await (lost ? route.abort() : route.fulfill({ response }));
      done.resolve(undefined);
    },
    { times: 1 },
  );
  return {
    status: answered.promise,
    release: async () => {
      release.resolve(undefined);
      await done.promise;
    },
  };
}

/** The API gets the next save and answers it, but the answer never reaches the page. */
async function holdAnswer(page: Page): Promise<{ status: Promise<number> }> {
  const { promise, resolve } = Promise.withResolvers<number>();
  await page.route(
    PASSWORD,
    async (route) => {
      resolve((await route.fetch()).status());
    },
    { times: 1 },
  );
  return { status: promise };
}

/** The view box and the path of the logo mark, as the design document draws them. */
function designedMark(): { viewBox: string; path: string } {
  const design = readFileSync(path.resolve(__dirname, '../../../../docs/design.md'), 'utf8');
  const [, viewBox = '', drawn = ''] =
    /view box `([\d ]+)`[\s\S]*?```text\s+(M[^\n]+)/.exec(design) ?? [];
  expect(drawn).not.toBe('');
  return { viewBox, path: drawn.trim() };
}

/** The mark that stands beside the name in `within`. */
const markIn = (within: Locator) =>
  within.getByText('Workaholyx', { exact: true }).locator('..').locator('svg');

async function expectMark(within: Locator): Promise<void> {
  const mark = markIn(within);
  const { viewBox, path: drawn } = designedMark();
  await expect(mark).toHaveAttribute('viewBox', viewBox);
  await expect(mark).toHaveAttribute('aria-hidden', 'true');
  await expect(mark.locator('path')).toHaveCount(1);
  await expect(mark.locator('path')).toHaveAttribute('d', drawn);
  const box = await mark.boundingBox();
  const name = await within.getByText('Workaholyx', { exact: true }).boundingBox();
  expect(box?.width).toBe(32);
  expect(box?.height).toBeCloseTo((32 * 565) / 830, 0);
  expect((name?.x ?? 0) - (box?.x ?? 0) - (box?.width ?? 0)).toBeCloseTo(10, 1);
}

test('shows the bar at desktop and phone width', async ({ page }) => {
  await openAs(page, await verifiedAccount(), '/');
  const bar = page.getByRole('banner');
  const link = bar.getByRole('link');
  // The gutter of design.md 4.4: clamp(24px, 3vw, 56px), and 16px on a phone.
  for (const [width, height, gutter] of [
    [1280, 64, 38.4],
    [780, 64, 24],
    [390, 56, 16],
  ] as const) {
    await page.setViewportSize({ width, height: 844 });
    expect(await bar.boundingBox()).toEqual({ x: 0, y: 0, width, height });
    expect((await link.boundingBox())?.x).toBeCloseTo(gutter, 1);
    const menu = await accountMenu(page).boundingBox();
    expect((menu?.x ?? 0) + (menu?.width ?? 0)).toBeCloseTo(width - gutter, 1);
  }
  // No location, connection state or notifications: there is no data for them yet.
  await expect(bar).toHaveText('WorkaholyxTU');
  await expect(bar.getByRole('link')).toHaveCount(1);
  await expect(bar.getByRole('button')).toHaveCount(1);
  await expectFingerSize(link);
  await expectFingerSize(accountMenu(page));

  // Filled with the canvas, and nothing else: no ring, shadow or radius.
  const look = (target: Element, color: string) => {
    const wanted = document.body.appendChild(document.createElement('i'));
    wanted.style.backgroundColor = color;
    const read = (element: Element) => {
      const { backgroundColor, borderRadius, borderTopWidth, borderBottomWidth, boxShadow } =
        getComputedStyle(element);
      return [backgroundColor, borderRadius, borderTopWidth, borderBottomWidth, boxShadow];
    };
    const both = [read(target), read(wanted)];
    wanted.remove();
    return both;
  };
  for (const scheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await expect.poll(() => theme(page)).toBe(scheme);
    for (const [target, color] of [
      [bar, 'var(--surface-canvas)'],
      // The row inside the header is not a second surface on it.
      [bar.locator('> div'), 'transparent'],
    ] as const) {
      const [is, should] = await target.evaluate(look, color);
      expect(is, scheme).toEqual(should);
    }
  }

  // It stays at the top while the page scrolls.
  await page.getByRole('main').evaluate((main) => {
    main.append(Object.assign(document.createElement('div'), { style: 'height: 3000px' }));
    window.scrollTo(0, 1000);
  });
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(1000);
  expect((await bar.boundingBox())?.y).toBe(0);
});

test('draws the logo mark of the design beside the wordmark', async ({ page }) => {
  await openAs(page, await verifiedAccount(), '/');
  const link = page.getByRole('banner').getByRole('link', { name: 'Workaholyx', exact: true });
  await expectMark(link);
  for (const scheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await expect.poll(() => theme(page)).toBe(scheme);
    const [fill, accent] = await markIn(link)
      .locator('path')
      .evaluate((drawn) => {
        const wanted = document.body.appendChild(document.createElement('i'));
        wanted.style.color = 'var(--primary)';
        const both = [getComputedStyle(drawn).fill, getComputedStyle(wanted).color];
        wanted.remove();
        return both;
      });
    expect(fill, scheme).toBe(accent);
  }
});

test('shows the logo mark beside the wordmark before the sign-in, without a link', async ({
  page,
}) => {
  await page.goto(`${webOrigin()}/sign-in`);
  await expect(heading(page, 'Sign in')).toBeVisible();
  await expectMark(page.getByRole('main'));
  await expect(page.getByRole('link', { name: 'Workaholyx' })).toHaveCount(0);
});

test('stands below the banner of an outdated version until the page scrolls', async ({ page }) => {
  await openAs(page, await verifiedAccount(), '/');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route(LOGOUT, (route) => refuse(route, 409, 'CLIENT_OUTDATED'));
  await signOut(page);
  await expectSignOutError(page, /A new version is available/);
  const reload = await button(page, 'Reload').boundingBox();
  const bar = page.getByRole('banner');
  expect((await bar.boundingBox())?.y).toBeGreaterThanOrEqual(
    (reload?.y ?? 0) + (reload?.height ?? 0),
  );
  await page.getByRole('main').evaluate((main) => {
    main.append(Object.assign(document.createElement('div'), { style: 'height: 3000px' }));
    window.scrollTo(0, 1000);
  });
  await expect.poll(async () => (await bar.boundingBox())?.y).toBe(0);
});

for (const state of ['', ' and its error', ', its error and the banner above it'] as const) {
  test(`never hides what has the focus under the bar${state}`, async ({ page }) => {
    await openAs(page, await verifiedAccount());
    // A desktop window at 400% zoom.
    await page.setViewportSize({ width: 320, height: 256 });
    if (state !== '') {
      const outdated = state.includes('banner');
      await page.route(LOGOUT, (route) =>
        outdated ? refuse(route, 409, 'CLIENT_OUTDATED') : route.abort(),
      );
      await signOut(page);
      await expectSignOutError(
        page,
        outdated
          ? /A new version is available/
          : 'The server could not be reached. Check your connection.',
      );
      // Only the banner has this button.
      if (outdated) await expect(button(page, 'Reload')).toBeVisible();
    }
    await button(page, 'Change password').focus();
    await page.evaluate(() => {
      window.scrollTo(0, document.documentElement.scrollHeight);
    });
    for (const field of [chosen(page), current(page)]) {
      await page.keyboard.press('Shift+Tab');
      await expect(field).toBeFocused();
      await expect
        .poll(async () => {
          const header = await page.getByRole('banner').boundingBox();
          return ((await field.boundingBox())?.y ?? 0) - (header?.y ?? 0) - (header?.height ?? 0);
        })
        .toBeGreaterThanOrEqual(0);
    }
  });
}

// Inside `<main>`: room after it would scroll the bar away, which sticks within the content.
const lengthen = (page: Page) =>
  page.getByRole('main').evaluate((main) => {
    main.style.paddingBottom = '3000px';
  });

for (const state of ['', ' and its error'] as const) {
  test(`keeps its place when a control of the bar gets the focus${state}`, async ({ page }) => {
    await openAs(page, await verifiedAccount());
    if (state !== '') {
      await page.route(LOGOUT, (route) => route.abort());
      await signOut(page);
      await expectSignOutError(page, 'The server could not be reached. Check your connection.');
    }
    await lengthen(page);
    await page.evaluate(() => {
      window.scrollTo(0, 600);
    });
    expect((await page.getByRole('banner').boundingBox())?.y).toBe(0);
    await accountMenu(page).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menu')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(accountMenu(page)).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(accountMenu(page)).not.toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(600);
  });
}

for (const state of ['', ' and its error'] as const) {
  // A desktop window, and the same at 400% zoom.
  const windows = [
    [1280, 800],
    [320, 256],
  ] as const;
  // A long form, without any Tab: the guard of the bar would hide a missing rule of the style sheet.
  const openLong = async (page: Page) => {
    const account = await verifiedAccount();
    const organization = await insertedOrganization({ member: account, name: 'Acme' });
    await openAs(page, account, `/organizations/${organization}/workspaces/new`);
    if (state !== '') {
      await page.route(LOGOUT, (route) => route.abort());
      await signOut(page);
      await expectSignOutError(page, 'The server could not be reached. Check your connection.');
    }
    await lengthen(page);
    return page.getByLabel('Name', { exact: true });
  };
  const barBottom = async (page: Page) => {
    const bar = await page.getByRole('banner').boundingBox();
    // A bar that has scrolled away would let everything pass.
    expect(bar?.y).toBe(0);
    return bar?.height ?? 0;
  };

  test(`keeps the field typed in out from under the bar${state}`, async ({ page }) => {
    const field = await openLong(page);
    for (const [width, height] of windows) {
      await page.setViewportSize({ width, height });
      await field.focus();
      await page.evaluate(() => {
        window.scrollTo(0, 1200);
      });
      await page.keyboard.type('A');
      await expect
        .poll(async () => ((await field.boundingBox())?.y ?? 0) - (await barBottom(page)))
        .toBeGreaterThanOrEqual(0);
    }
  });

  test(`passes over nothing under the bar with Page Down${state}`, async ({ page }) => {
    await openLong(page);
    for (const [width, height] of windows) {
      await page.setViewportSize({ width, height });
      const before = await page.evaluate(() => {
        (document.activeElement as HTMLElement).blur();
        window.scrollTo(0, 600);
        return window.scrollY;
      });
      await page.keyboard.press('PageDown');
      // The browser scrolls smoothly: read until the page is still.
      let last = before;
      await expect
        .poll(
          async () => {
            const now = await page.evaluate(() => window.scrollY);
            const still = now > before && now === last;
            last = now;
            return still;
          },
          { intervals: [250] },
        )
        .toBe(true);
      expect(last - before).toBeLessThanOrEqual(height - (await barBottom(page)));
    }
  });
}

for (const width of [320, 390, 1280]) {
  test(`shows the label of the account menu beside the error of a sign-out, ${String(width)}px`, async ({
    page,
  }) => {
    await openAs(page, await verifiedAccount());
    await page.setViewportSize({ width, height: 700 });
    await page.route(LOGOUT, (route) => route.abort());
    await signOut(page);
    await expectSignOutError(page, 'The server could not be reached. Check your connection.');
    // The focus is back on the button, so its label shows.
    const label = page
      .locator('[data-radix-popper-content-wrapper]')
      .filter({ hasText: 'Account menu' });
    await expect(label).toBeVisible();
    const error = await page.getByRole('banner').getByRole('alert').boundingBox();
    const box = await label.boundingBox();
    if (error === null || box === null) throw new Error('Not on the screen.');
    const apart =
      box.y + box.height <= error.y ||
      box.y >= error.y + error.height ||
      box.x + box.width <= error.x ||
      box.x >= error.x + error.width;
    expect(apart, JSON.stringify({ error, box })).toBe(true);
  });
}

for (const state of ['', ' and its error'] as const) {
  // 8px covered is where Firefox does not scroll; a filled text box is where no browser does.
  test(`brings a control that Tab reaches out from under the bar${state}`, async ({ page }) => {
    const account = await verifiedAccount();
    const organization = await insertedOrganization({ member: account, name: 'Acme' });
    await openAs(page, account, `/organizations/${organization}/workspaces/new`);
    const name = page.getByLabel('Name', { exact: true });
    const text = page.getByLabel('Description (optional)', { exact: true });
    const zone = page.getByLabel('Time zone', { exact: true });
    await text.fill(Array.from({ length: 12 }, (_, line) => `line ${String(line)}`).join('\n'));
    if (state !== '') {
      await page.route(LOGOUT, (route) => route.abort());
      await signOut(page);
      await expectSignOutError(page, 'The server could not be reached. Check your connection.');
    }
    await page.setViewportSize({ width: 390, height: 400 });
    // Room below, so that every field can be scrolled under the bar.
    await page.evaluate(() => {
      document.body.style.paddingBottom = '2000px';
    });
    for (const [field, next] of [
      [name, text],
      [text, zone],
    ] as const) {
      for (const covered of [8, 40]) {
        await next.evaluate((element) => {
          (element as HTMLElement).focus({ preventScroll: true });
        });
        await field.evaluate((element, hidden) => {
          const bar = document.querySelector('header')?.getBoundingClientRect().bottom ?? 0;
          window.scrollBy(0, element.getBoundingClientRect().top - (bar - hidden));
        }, covered);
        await page.keyboard.press('Shift+Tab');
        await expect(field).toBeFocused();
        await expect
          .poll(() =>
            field.evaluate(
              (element) =>
                element.getBoundingClientRect().top -
                (document.querySelector('header')?.getBoundingClientRect().bottom ?? 0),
            ),
          )
          // With room for the focus ring, which stands outside its control.
          .toBeGreaterThanOrEqual(4);
      }
    }
  });
}

test('scrolls only for a Tab that moves the focus within the page', async ({ page }) => {
  const account = await verifiedAccount();
  const organization = await insertedOrganization({ member: account, name: 'Acme' });
  await openAs(page, account, `/organizations/${organization}/workspaces/new`);
  await page.setViewportSize({ width: 390, height: 400 });
  await page.evaluate(() => {
    document.body.style.paddingBottom = '2000px';
  });
  // How far the page moves when this has the focus, out of sight, and the key comes up. The event is
  // written here, so that the browser itself moves nothing.
  const moved = (target: Locator, keys: { ctrlKey?: boolean; metaKey?: boolean } = {}) =>
    target.evaluate((element, held) => {
      (element as HTMLElement).focus({ preventScroll: true });
      window.scrollTo(0, 600);
      const before = window.scrollY;
      document.dispatchEvent(new KeyboardEvent('keyup', { key: 'Tab', ...held }));
      return window.scrollY - before;
    }, keys);
  const field = page.getByLabel('Name', { exact: true });
  expect(await moved(field, { ctrlKey: true })).toBe(0);
  expect(await moved(field, { metaKey: true })).toBe(0);
  expect(await moved(page.getByRole('banner').getByRole('link'))).toBe(0);
  expect(await moved(field)).toBeLessThan(0);
});

test('shows the name and email without a control to change them', async ({ page }) => {
  const account = await verifiedAccount('Person A');
  await openAs(page, account);
  await expect(page).toHaveTitle('Settings · Workaholyx');
  const main = page.getByRole('main');
  await expect(main.getByRole('definition').nth(0)).toHaveText(account.name);
  await expect(main.getByRole('definition').nth(1)).toHaveText(account.email);
  await expect(main.locator('input, textarea, select, [contenteditable]')).toHaveCount(2);
  await expect(main.locator('input[type=password]')).toHaveCount(2);
  await expect(main.getByRole('button')).toHaveText(['Change password']);
  await expect(main.getByRole('link')).toHaveCount(0);
});

test('changes the password and ends the other sessions', async ({ page, browser }) => {
  const account = await verifiedAccount();
  const elsewhere = await browser.newContext();
  const other = await elsewhere.newPage();
  await openAs(other, account);
  await openAs(page, account);

  await change(page, account.password, NEW);
  await expect(status(page)).toHaveText(CHANGED);
  await expect(current(page)).toHaveValue('');
  await expect(chosen(page)).toHaveValue('');
  await expect(button(page, 'Change password')).toBeFocused();
  expect(await focusTab(page)).toBe(200);
  await expect(status(page)).toHaveText(CHANGED);
  expect(await focusTab(other)).toBe(401);
  await expect(heading(other, 'Sign in')).toBeVisible();
  await elsewhere.close();

  const fresh = await browser.newContext();
  expect(await login(fresh, account)).toBe(401);
  expect(await login(fresh, account, NEW)).toBe(200);
  await fresh.close();

  // The message is about the last attempt only.
  await button(page, 'Change password').click();
  await expect(current(page)).toHaveAttribute('aria-invalid', 'true');
  await expect(status(page)).toHaveCount(0);
});

test('shows a wrong current password at its field', async ({ page }) => {
  const account = await verifiedAccount();
  await openAs(page, account);
  await change(page, 'fake-wrong-password', NEW);
  await expect(current(page)).toHaveAccessibleDescription('This is not your current password.');
  await expect(current(page)).toHaveAttribute('aria-invalid', 'true');
  await expect(current(page)).toBeFocused();
  await expect(chosen(page)).not.toHaveAttribute('aria-invalid');
  await expect(alert(page)).toHaveCount(0);
  // Refused, not signed out, and what was typed stays.
  await expect(chosen(page)).toHaveValue(NEW);
  expect(await focusTab(page)).toBe(200);

  await change(page, account.password, 'short');
  await expect(chosen(page)).toHaveAccessibleDescription(
    '12 to 128 characters. Use 12 to 128 characters.',
  );
  await expect(chosen(page)).toBeFocused();
  await expect(current(page)).not.toHaveAttribute('aria-invalid');
  await change(page, account.password, NEW);
  await expect(status(page)).toHaveText(CHANGED);
});

for (const [code, httpStatus, text] of [
  [
    'PASSWORD_RESET_REQUIRED',
    403,
    'Your password must be reset. Sign out, then use "Forgot your password?" on the sign-in page.',
  ],
  ['RATE_LIMITED', 429, 'Too many attempts. Try again in 60 minutes.'],
] as const) {
  test(`says why the password was not changed: ${code}`, async ({ page }) => {
    const account = await verifiedAccount();
    await openAs(page, account);
    await page.route(PASSWORD, (route) => refuse(route, httpStatus, code));
    await change(page, account.password, NEW);
    await expect(alert(page)).toHaveText(text);
    // Still signed in, and what was typed stays.
    await expect(accountMenu(page)).toBeVisible();
    await expect(current(page)).toHaveValue(account.password);
    await expect(chosen(page)).toHaveValue(NEW);
    if (code !== 'PASSWORD_RESET_REQUIRED') return;
    // The way on that the text names is there.
    await signOut(page);
    await expect(page.getByRole('link', { name: 'Forgot your password?' })).toBeVisible();
  });
}

test('adds a password that signs in', async ({ page, browser }) => {
  const account = await verifiedAccount();
  expect(await login(page.context(), account)).toBe(200);
  await removePassword(account);
  await page.goto(`${webOrigin()}/settings`);
  await expect(button(page, 'Add password')).toBeVisible();
  await expect(current(page)).toHaveCount(0);

  await chosen(page).fill(NEW);
  await button(page, 'Add password').click();
  await expect(status(page)).toHaveText(
    'Your password is saved. You can now sign in with your email address and this password.',
  );
  await expect(button(page, 'Change password')).toBeFocused();
  await expect(current(page)).toHaveValue('');
  await expect(chosen(page)).toHaveValue('');

  const fresh = await browser.newContext();
  expect(await login(fresh, account, NEW)).toBe(200);
  await fresh.close();
});

test('never adds a password to the account of another tab', async ({ page, context }) => {
  const [a, b] = [await verifiedAccount('Person A'), await verifiedAccount('Person B')];
  expect(await login(context, a)).toBe(200);
  await removePassword(a);
  await page.goto(`${webOrigin()}/settings`);
  await chosen(page).fill(NEW);
  // Person B has no password either, so the API would take this one. This tab has not heard of B.
  expect(await login(context, b)).toBe(200);
  await removePassword(b);
  const sent: string[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/api/me/password')) sent.push(request.method());
  });
  await button(page, 'Add password').click();
  await expect(page.getByRole('main')).toContainText(b.email);
  await expect(chosen(page)).toHaveValue('');
  await expect(status(page)).toHaveCount(0);
  await expect(page.getByText(UNSURE_ADDED)).toHaveCount(0);
  expect(sent).toEqual([]);
});

test('sends no password while it is not known whose session it is', async ({ page, context }) => {
  const account = await verifiedAccount();
  expect(await login(context, account)).toBe(200);
  await removePassword(account);
  await page.goto(`${webOrigin()}/settings`);
  await chosen(page).fill(NEW);
  const sent: string[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/api/me/password')) sent.push(request.method());
  });
  await page.route(ME, (route) => route.abort());
  await button(page, 'Add password').click();
  await expect(alert(page)).toHaveText(/could not be reached/);
  await expect(page.getByText(UNSURE_ADDED)).toHaveCount(0);
  expect(sent).toEqual([]);
  await page.unroute(ME);
  await expect(chosen(page)).toHaveValue(NEW);
  await button(page, 'Add password').click();
  await expect(status(page)).toContainText('Your password is saved.');
  expect(sent).toEqual(['POST']);
});

test('explains that another tab has added a password, and asks for it', async ({ page }) => {
  const account = await verifiedAccount();
  expect(await login(page.context(), account)).toBe(200);
  await removePassword(account);
  await page.goto(`${webOrigin()}/settings`);
  await chosen(page).fill(NEW);
  const added = await page.request.post(`${webOrigin()}/api/me/password`, {
    headers: { [CLIENT_VERSION_HEADER]: String(CLIENT_VERSION), Origin: webOrigin() },
    data: { newPassword: 'fake-password-of-the-other-tab' },
  });
  expect(added.status()).toBe(204);

  await button(page, 'Add password').click();
  await expect(alert(page)).toHaveText('Your account already has a password.');
  await expect(page.locator(':focus')).toHaveText('Your account already has a password.');
  await expect(chosen(page)).toHaveValue(NEW);
  await current(page).fill('fake-password-of-the-other-tab');
  await button(page, 'Change password').click();
  await expect(status(page)).toHaveText(CHANGED);
});

test('explains that the account has no password any more, and adds one', async ({ page }) => {
  const account = await verifiedAccount();
  await openAs(page, account);
  await removePassword(account);
  await change(page, account.password, NEW);
  await expect(alert(page)).toHaveText('Your account has no password yet.');
  await expect(current(page)).toHaveCount(0);
  await expect(chosen(page)).toHaveValue(NEW);
  await button(page, 'Add password').click();
  await expect(status(page)).toContainText('Your password is saved.');
});

for (const cause of [
  'a 401',
  'another tab',
  'the page cache',
  'a lost connection',
  'an internal error',
] as const) {
  test(`says that the password may be saved after ${cause}`, async ({ page, context }) => {
    const account = await verifiedAccount();
    await openAs(page, account);
    if (cause === 'a lost connection') {
      await page.route(
        PASSWORD,
        async (route) => {
          expect((await route.fetch()).status()).toBe(204);
          await route.abort();
        },
        { times: 1 },
      );
      await change(page, account.password, NEW);
      await expect(alert(page)).toHaveText(/could not be reached/);
    } else if (cause === 'an internal error') {
      await page.route(
        PASSWORD,
        async (route) => {
          expect((await route.fetch()).status()).toBe(204);
          await refuse(route, 500, 'INTERNAL_ERROR');
        },
        { times: 1 },
      );
      await change(page, account.password, NEW);
      await expect(alert(page)).toHaveText('Something went wrong. Please try again.');
    } else {
      const answered = await holdAnswer(page);
      await change(page, account.password, NEW);
      expect(await answered.status).toBe(204);
    }
    if (cause === 'a 401') {
      await context.clearCookies();
      expect(await focusTab(page)).toBe(401);
      await page.getByLabel('Email', { exact: true }).fill(account.email);
      await page.getByLabel('Password', { exact: true }).fill(NEW);
      await button(page, 'Sign in').click();
    } else if (cause === 'the page cache') {
      await page.evaluate(() =>
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })),
      );
    } else if (cause === 'another tab') {
      const other = await context.newPage();
      await other.goto(webOrigin());
      await signOut(other);
      await expect(heading(page, 'Sign in')).toBeVisible();
      await other.getByLabel('Email', { exact: true }).fill(account.email);
      await other.getByLabel('Password', { exact: true }).fill(NEW);
      await button(other, 'Sign in').click();
      // After a sign-out no tab goes back to its page.
      await expect(accountMenu(page)).toBeVisible();
      await goToSettings(page);
    }
    await expect(heading(page, 'Settings')).toBeVisible();
    await expect(status(page)).toHaveText(UNSURE);

    // What the text says to do: the new password first.
    await change(page, NEW, 'fake-newest-password');
    await expect(status(page)).toHaveText(CHANGED);
    await page.getByRole('link', { name: 'Workaholyx' }).click();
    await expect(heading(page, 'Welcome')).toBeVisible();
    await (await openAccountMenu(page)).getByRole('menuitem', { name: 'Settings' }).click();
    await expect(button(page, 'Change password')).toBeVisible();
    await expect(status(page)).toHaveCount(0);
  });
}

for (const [result, lost] of [
  ['saved', false],
  ['refused', false],
  ['lost', true],
] as const) {
  for (const back of ['before', 'after'] as const) {
    test(`says that a result was not shown: ${result}, back ${back} it arrives`, async ({
      page,
    }) => {
      const account = await verifiedAccount();
      await openAs(page, account);
      const answer = await delayAnswer(page, lost);
      const refused = result === 'refused';
      await change(page, refused ? 'fake-wrong-password' : account.password, NEW);
      expect(await answer.status).toBe(refused ? 401 : 204);
      // Not while the person waits for it on the page that sent it.
      await expect(button(page, 'Change password')).toHaveAttribute('aria-busy', 'true');
      await expect(status(page)).toHaveCount(0);
      await goHome(page);
      if (back === 'after') await answer.release();
      await goToSettings(page);
      await expect(status(page)).toHaveText(UNSURE);
      if (back === 'before') await answer.release();
      // What the text says to do.
      await change(page, NEW, 'fake-newest-password');
      if (refused) {
        await expect(current(page)).toHaveAccessibleDescription(
          'This is not your current password.',
        );
        await change(page, account.password, 'fake-newest-password');
      }
      await expect(status(page)).toHaveText(CHANGED);
      await goHome(page);
      await goToSettings(page);
      await expect(status(page)).toHaveCount(0);
    });
  }
}

test('an answer settles no other save that is still under way', async ({ page }) => {
  const account = await verifiedAccount();
  await openAs(page, account);
  const first = await delayAnswer(page);
  await change(page, account.password, NEW);
  expect(await first.status).toBe(204);
  await goHome(page);
  await goToSettings(page);
  // The second save is answered while the first still is not.
  await change(page, 'fake-wrong-password', NEW);
  await expect(current(page)).toHaveAccessibleDescription('This is not your current password.');
  await goHome(page);
  await goToSettings(page);
  await expect(status(page)).toHaveText(UNSURE);
  await first.release();
  await change(page, NEW, 'fake-newest-password');
  await expect(status(page)).toHaveText(CHANGED);
  await goHome(page);
  await goToSettings(page);
  await expect(status(page)).toHaveCount(0);
});

test('a success settles a save that is still under way', async ({ page }) => {
  const account = await verifiedAccount();
  await openAs(page, account);
  const first = await delayAnswer(page);
  await change(page, account.password, NEW);
  expect(await first.status).toBe(204);
  await goHome(page);
  await goToSettings(page);
  await expect(status(page)).toHaveText(UNSURE);
  await change(page, NEW, 'fake-newest-password');
  await expect(status(page)).toHaveText([CHANGED]);
  // Neither before the late answer nor after it.
  for (const late of [false, true]) {
    if (late) await first.release();
    await goHome(page);
    await goToSettings(page);
    await expect(status(page)).toHaveCount(0);
  }
});

for (const earlier of [false, true]) {
  test(`too many attempts ${earlier ? 'keep the' : 'add no'} warning about a save`, async ({
    page,
  }) => {
    const account = await verifiedAccount();
    await openAs(page, account);
    // The API's own limit: 10 saves per account in an hour.
    for (let attempt = 0; attempt < (earlier ? 9 : 10); attempt += 1) {
      const answer = await page.request.put(`${webOrigin()}/api/me/password`, {
        headers: { [CLIENT_VERSION_HEADER]: String(CLIENT_VERSION), Origin: webOrigin() },
        data: { currentPassword: 'fake-wrong-password', newPassword: NEW },
      });
      expect(answer.status()).toBe(401);
    }
    if (earlier) {
      const answer = await delayAnswer(page, true);
      await change(page, account.password, NEW);
      expect(await answer.status).toBe(204);
      await answer.release();
      await expect(alert(page)).toHaveText(/could not be reached/);
    }
    await change(page, account.password, NEW);
    await expect(alert(page)).toHaveText(/^Too many attempts\./);
    for (const visit of ['the same', 'the next']) {
      if (visit === 'the next') {
        await goHome(page);
        await goToSettings(page);
      }
      await expect(status(page), visit).toHaveText(earlier ? [UNSURE] : []);
    }
  });
}

for (const earlier of [false, true]) {
  test(`a save after the session ended ${earlier ? 'keeps the' : 'adds no'} warning about a save`, async ({
    page,
    context,
  }) => {
    const account = await verifiedAccount();
    await openAs(page, account);
    if (earlier) {
      await page.route(PASSWORD, (route) => route.abort(), { times: 1 });
      await change(page, account.password, NEW);
      await expect(alert(page)).toHaveText(/could not be reached/);
    }
    await context.clearCookies();
    const answered = page.waitForResponse(PASSWORD);
    await change(page, account.password, NEW);
    expect((await answered).status()).toBe(401);
    await page.getByLabel('Email', { exact: true }).fill(account.email);
    await page.getByLabel('Password', { exact: true }).fill(account.password);
    await button(page, 'Sign in').click();
    await expect(heading(page, 'Settings')).toBeVisible();
    await expect(chosen(page)).toBeVisible();
    await expect(status(page)).toHaveText(earlier ? [UNSURE] : []);
  });
}

for (const earlier of [false, true]) {
  test(`an outdated page ${earlier ? 'keeps' : 'adds no'} warning about a save`, async ({
    page,
  }) => {
    const account = await verifiedAccount();
    await openAs(page, account);
    if (earlier) {
      await page.route(PASSWORD, (route) => route.abort(), { times: 1 });
      await change(page, account.password, NEW);
      await expect(alert(page)).toHaveText(/could not be reached/);
    }
    await page.route(PASSWORD, (route) => refuse(route, 409, 'CLIENT_OUTDATED'), { times: 1 });
    // Refused by the API, and then by the page itself.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await change(page, account.password, NEW);
      await expect(alert(page)).toHaveText(/A new version is available/);
      await goHome(page);
      await goToSettings(page);
      await expect(status(page)).toHaveCount(earlier ? 1 : 0);
    }
    if (earlier) await expect(status(page)).toHaveText(UNSURE);
  });
}

test('says what to try when an added password may be saved', async ({ page }) => {
  const account = await verifiedAccount();
  expect(await login(page.context(), account)).toBe(200);
  await removePassword(account);
  await page.goto(`${webOrigin()}/settings`);
  const answer = await delayAnswer(page, true);
  await chosen(page).fill(NEW);
  await button(page, 'Add password').click();
  expect(await answer.status).toBe(204);
  await answer.release();
  await expect(status(page)).toHaveText(UNSURE_ADDED);
  await button(page, 'Add password').click();
  await expect(alert(page)).toHaveText('Your account already has a password.');
  await expect(status(page)).toHaveText(UNSURE);
  await change(page, NEW, 'fake-newest-password');
  await expect(status(page)).toHaveText(CHANGED);
});

test('tells no other account about a save without an answer', async ({ page, context }) => {
  const [a, b] = [await verifiedAccount('Person A'), await verifiedAccount('Person B')];
  await openAs(page, a);
  const answered = await holdAnswer(page);
  await change(page, a.password, NEW);
  expect(await answered.status).toBe(204);
  await context.clearCookies();
  expect(await focusTab(page)).toBe(401);

  const signIn = async (account: Account, password: string) => {
    await page.getByLabel('Email', { exact: true }).fill(account.email);
    await page.getByLabel('Password', { exact: true }).fill(password);
    await button(page, 'Sign in').click();
    await expect(accountMenu(page)).toBeVisible();
  };
  await signIn(b, b.password);
  await expect(page.getByText(b.email)).toBeVisible();
  await expect(button(page, 'Change password')).toBeVisible();
  await expect(status(page)).toHaveCount(0);
  // Not even after B's own save, which says nothing about A's.
  await change(page, b.password, NEW);
  await expect(status(page)).toHaveText(CHANGED);
  await signOut(page);
  await expect(heading(page, 'Sign in')).toBeVisible();
  await signIn(a, NEW);
  // B signed out on purpose, so the sign-in does not lead back to the settings.
  await goToSettings(page);
  await expect(page.getByText(a.email)).toBeVisible();
  await expect(status(page)).toHaveText(UNSURE);

  // Any answer of the API to the next save ends it; the text stays while the person tries.
  await change(page, a.password, NEW);
  await expect(current(page)).toHaveAccessibleDescription('This is not your current password.');
  await expect(status(page)).toHaveText(UNSURE);
  await page.getByRole('link', { name: 'Workaholyx' }).click();
  await expect(heading(page, 'Welcome')).toBeVisible();
  await page.goBack();
  await expect(button(page, 'Change password')).toBeVisible();
  await expect(status(page)).toHaveCount(0);
});

test('sends one request for a double click and Enter, and keeps the passwords to itself', async ({
  page,
}) => {
  const printed: string[] = [];
  page.on('console', (message) => printed.push(message.text()));
  const account = await verifiedAccount();
  await openAs(page, account);
  const released = Promise.withResolvers<undefined>();
  const bodies: unknown[] = [];
  await page.route(PASSWORD, async (route) => {
    bodies.push([route.request().method(), route.request().postDataJSON()]);
    await released.promise;
    await route.continue();
  });
  await current(page).fill(account.password);
  await chosen(page).fill(NEW);
  await button(page, 'Change password').dblclick();
  await expect(button(page, 'Change password')).toHaveAttribute('aria-busy', 'true');
  await chosen(page).press('Enter');
  released.resolve(undefined);
  await expect(status(page)).toHaveText(CHANGED);
  expect(bodies).toEqual([['PUT', { currentPassword: account.password, newPassword: NEW }]]);

  const kept = await page.evaluate(() =>
    JSON.stringify([
      Object.entries(localStorage),
      Object.entries(sessionStorage),
      location.href,
      history.state,
    ]),
  );
  for (const secret of [account.password, NEW]) {
    expect(kept).not.toContain(secret);
    expect(printed.join('\n')).not.toContain(secret);
  }
  await expect(current(page)).toHaveAttribute('autocomplete', 'current-password');
  await expect(chosen(page)).toHaveAttribute('autocomplete', 'new-password');
  await expect(page.locator('form')).toHaveAttribute('method', 'post');
});

test('applies the theme at once, keeps it and follows the device', async ({ page, context }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await openAs(page, await verifiedAccount(), '/');
  const other = await context.newPage();
  await other.emulateMedia({ colorScheme: 'dark' });
  await other.goto(webOrigin());
  await expect(accountMenu(other)).toBeVisible();
  const choose = async (name: string) => {
    const menu = await openAccountMenu(page);
    await menu.getByRole('menuitemradio', { name }).click();
    await expect(menu).toBeHidden();
  };
  const expectChosen = async (name: string) => {
    const menu = await openAccountMenu(page);
    for (const each of ['System', 'Light', 'Dark']) {
      const item = menu.getByRole('menuitemradio', { name: each });
      await expect(item).toHaveAttribute('aria-checked', String(each === name));
      await expect(item.locator('svg')).toHaveCount(each === name ? 1 : 0);
    }
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
  };
  await expectChosen('System');
  expect(await theme(page)).toBe('dark');

  await choose('Light');
  expect(await theme(page)).toBe('light');
  await expect.poll(() => theme(other)).toBe('light');
  await page.reload();
  expect(await theme(page)).toBe('light');
  await expectChosen('Light');

  await choose('Dark');
  await page.emulateMedia({ colorScheme: 'light' });
  expect(await theme(page)).toBe('dark');
  await choose('System');
  expect(await theme(page)).toBe('light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect.poll(() => theme(page)).toBe('dark');
  expect(await page.evaluate(() => localStorage.length)).toBe(0);
  await page.reload();
  await expectChosen('System');
});

for (const [name, stored, device, expected] of [
  ['light', 'light', 'dark', 'light'],
  ['dark', 'dark', 'light', 'dark'],
  ['system, on a light device', null, 'light', 'light'],
  ['system, on a dark device', null, 'dark', 'dark'],
  ['an unknown value', 'neon', 'light', 'light'],
  ['blocked storage', 'blocked', 'light', 'light'],
] as const) {
  test(`never paints another theme first: ${name}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: device });
    await page.addInitScript((value) => {
      if (value === 'blocked') {
        Object.defineProperty(window, 'localStorage', {
          get() {
            throw new DOMException('Blocked', 'SecurityError');
          },
        });
      } else if (value !== null) localStorage.setItem('workaholyx-theme', value);
      // Every theme the page had from the moment it has something to paint.
      const seen: unknown[] = [];
      Object.assign(window, { seen });
      new MutationObserver(() => {
        const { theme: now } = document.documentElement.dataset;
        if (document.querySelector('body') !== null && seen.at(-1) !== now) seen.push(now);
      }).observe(document, { subtree: true, childList: true, attributes: true });
    }, stored);
    await openAs(page, await verifiedAccount(), '/');
    const seen = () => page.evaluate(() => (window as unknown as { seen: unknown[] }).seen);
    expect(await seen()).toEqual([expected]);
    if (stored !== 'blocked') return;

    // The choice then lasts until the next load.
    const menu = await openAccountMenu(page);
    await menu.getByRole('menuitemradio', { name: 'Dark' }).click();
    expect(await theme(page)).toBe('dark');
    await expect(
      (await openAccountMenu(page)).getByRole('menuitemradio', { name: 'Dark' }),
    ).toHaveAttribute('aria-checked', 'true');
  });
}

test('works by keyboard, and leaves the focus where it belongs', async ({ page }) => {
  await openAs(page, await verifiedAccount(), '/');
  await expect(heading(page, 'Welcome')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(accountMenu(page)).toBeFocused();
  await expect(page.getByRole('tooltip')).toHaveText('Account menu');

  await page.keyboard.press('Enter');
  const item = (name: string) => page.getByRole('menuitem', { name });
  await expect(item('Settings')).toBeFocused();
  // Reading /me again, as every return to the tab does, takes nothing away.
  expect(await focusTab(page)).toBe(200);
  await expect(item('Settings')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitemradio', { name: 'System' })).toBeFocused();
  await page.keyboard.press('End');
  await expect(item('Sign out')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(accountMenu(page)).toBeFocused();

  await page.keyboard.press('Enter');
  await expect(item('Settings')).toBeFocused();
  // Every place the focus goes to, until the menu is gone.
  await page.evaluate(() => {
    const places: unknown[] = [];
    Object.assign(window, { places });
    document.addEventListener('focusin', ({ target }) => {
      places.push((target as Element).textContent);
    });
  });
  await page.keyboard.press('Enter');
  await expect(heading(page, 'Settings')).toBeFocused();
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(heading(page, 'Settings')).toBeFocused();
  const places = await page.evaluate(() => (window as unknown as { places: unknown[] }).places);
  expect(places.at(-1)).toBe('Settings');
});

test('works by touch on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openAs(page, await verifiedAccount(), '/');
  const open = async () => {
    await accountMenu(page).tap();
    await expect(page.getByRole('menu')).toBeVisible();
  };
  await open();
  await settled(page);
  for (const item of await page.getByRole('menu').locator('[role^=menuitem]').all()) {
    await expectFingerSize(item);
  }
  await page.getByRole('menuitemradio', { name: 'Light' }).tap();
  await expect.poll(() => theme(page)).toBe('light');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await open();
  await page.getByRole('menuitem', { name: 'Settings' }).tap();
  await expect(heading(page, 'Settings')).toBeVisible();
  await expect(page.getByRole('menu')).toHaveCount(0);
  await open();
  await page.getByRole('menuitem', { name: 'Sign out' }).tap();
  await expect(heading(page, 'Sign in')).toBeVisible();
});

test('keeps the focus in the navigation when the server is reached again', async ({ page }) => {
  const account = await verifiedAccount();
  await openAs(page, account, '/');
  await page.route(ME, (route) => route.abort());
  await page.reload();
  await expect(button(page, 'Try again')).toBeVisible();
  // Nobody is known, so there is no account to open a menu for.
  await expect(accountMenu(page)).toHaveCount(0);
  const home = page.getByRole('link', { name: 'Workaholyx' });
  await home.focus();
  await page.unroute(ME);
  expect(await focusTab(page)).toBe(200);
  await expect(page.getByText(account.name)).toBeVisible();
  await expect(home).toBeFocused();
});

test('shows a sign-out at work, sends it once and says when it fails', async ({ page }) => {
  await openAs(page, await verifiedAccount(), '/');
  let requests = 0;
  const released = Promise.withResolvers<undefined>();
  // The API does not fail on demand.
  const fail = async (route: Route) => {
    requests += 1;
    await released.promise;
    await route.fulfill({ status: 503, body: '' });
  };
  await page.route(LOGOUT, fail);
  const item = (await openAccountMenu(page)).getByRole('menuitem', { name: 'Sign out' });
  await item.dblclick();
  await expect(item).toHaveAttribute('aria-busy', 'true');
  await expect(item).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Enter');
  released.resolve(undefined);
  await expectSignOutError(page, 'This is not available right now. Please try again later.');
  await expect(accountMenu(page)).toBeFocused();
  expect(requests).toBe(1);

  await page.unroute(LOGOUT);
  await signOut(page);
  await expect(heading(page, 'Sign in')).toBeFocused();
  await expect(alert(page)).toHaveCount(0);
  await expect(page.getByRole('banner')).toHaveCount(0);
});

test('tells the other tab about a sign-out without an answer after the page cache', async ({
  page,
  context,
}) => {
  const account = await verifiedAccount('Person A');
  await openAs(page, account);
  const other = await context.newPage();
  await other.goto(webOrigin());
  await expect(other.getByText(account.name)).toBeVisible();
  // The API ends the session, and its answer is lost. The connection stays away, so the page
  // cannot find out.
  await page.route(LOGOUT, async (route) => {
    expect((await route.fetch()).status()).toBe(204);
    await route.abort();
  });
  await page.route(ME, (route) => route.abort());
  await signOut(page);
  await expectSignOutError(page, /could not be reached/);
  await expect(other.getByText(account.name)).toBeVisible();
  await page.unroute(ME);
  // The test sends the event of the page cache itself. Chromium loads these pages again instead,
  // because of their `no-store`; a load forgets the sign-out, and the other tab is not told.
  await page.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })),
  );
  await expect(heading(page, 'Sign in')).toBeVisible();
  await expect(page).toHaveURL(`${webOrigin()}/sign-in`);
  // Nobody touched the other tab.
  await expect(heading(other, 'Sign in')).toBeVisible();
  await expect(other.getByText(account.name)).toHaveCount(0);
});

test('ends the error of a sign-out when another page opens', async ({ page }) => {
  await openAs(page, await verifiedAccount(), '/');
  await page.route(LOGOUT, (route) => route.abort());
  const error = page.getByRole('banner').getByRole('alert');
  await signOut(page);
  await expectSignOutError(page, /could not be reached/);
  await goToSettings(page);
  await expect(error).toHaveCount(0);
  await page.goBack();
  await expect(heading(page, 'Welcome')).toBeVisible();
  await expect(error).toHaveCount(0);
  await signOut(page);
  await expectSignOutError(page, /could not be reached/);
});

test('shows the error of a sign-out that an outdated page refuses at once', async ({ page }) => {
  await openAs(page, await verifiedAccount(), '/');
  await page.route(LOGOUT, (route) => refuse(route, 409, 'CLIENT_OUTDATED'));
  await signOut(page);
  await expectSignOutError(page, /A new version is available/);
  await goToSettings(page);
  await expect(page.getByRole('banner').getByRole('alert')).toHaveCount(0);
  await signOut(page);
  await expectSignOutError(page, /A new version is available/);
});

test('never shows the account menu to a person who is not verified', async ({ page }) => {
  expect(await login(page.context(), await registeredAccount())).toBe(200);
  await page.addInitScript(() => {
    new MutationObserver(() => {
      if (document.querySelector('header')) sessionStorage.setItem('bar', 'seen');
      if (document.querySelector('header button')) sessionStorage.setItem('menu', 'seen');
    }).observe(document, { childList: true, subtree: true });
  });
  await page.goto(`${webOrigin()}/settings`);
  await expect(page).toHaveURL(`${webOrigin()}/check-email`);
  const seen = await page.evaluate(() => ['bar', 'menu'].map((key) => sessionStorage.getItem(key)));
  expect(seen).toEqual(['seen', null]);
});

test('takes the initials of the first and the last word', () => {
  for (const [name, letters] of [
    ['Ada Lovelace', 'AL'],
    ['ada', 'A'],
    ['  ada  king lovelace ', 'AL'],
    ['\u{1D400}da \u{1D401}yron', '\u{1D400}\u{1D401}'],
  ] as const) {
    expect(initials(name)).toBe(letters);
  }
});

test('has one main area on every page, and the navigation bar behind the sign-in only', async ({
  page,
}) => {
  const check = async (path: string, title: string, bars: number) => {
    await page.goto(`${webOrigin()}${path}`);
    await expect(heading(page, title), path).toBeVisible();
    await expect(page.locator('main'), path).toHaveCount(1);
    // By element: a header inside `main` has no banner role.
    await expect(page.locator('header'), path).toHaveCount(bars);
  };
  for (const [path, title] of [
    ['/sign-in', 'Sign in'],
    ['/register', 'Create an account'],
    ['/forgot-password', 'Reset your password'],
    ['/verify-email', 'This link does not work'],
    ['/reset-password', 'This link does not work'],
    ['/no-such-page', 'Page not found'],
    ['/design-system?fail=1', 'Something went wrong'],
  ] as const) {
    await check(path, title, 0);
  }
  expect(await login(page.context(), await verifiedAccount())).toBe(200);
  await check('/', 'Welcome', 1);
  await check('/settings', 'Settings', 1);
  await page.goto(`${webOrigin()}/design-system`);
  await expect(page.locator('main')).toHaveCount(1);
});

for (const scheme of ['dark', 'light'] as const) {
  test(`is accessible in every state, on a phone too: ${scheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    const account = await verifiedAccount('Very '.repeat(19) + 'Long');
    await openAs(page, account);
    await expect(button(page, 'Change password')).toBeVisible();
    await expect(accountMenu(page)).toHaveAccessibleName('Account menu, VL');
    await expectAccessible(page);
    await page.setViewportSize({ width: 390, height: 844 });
    const fits = async () => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    };
    await fits();
    for (const target of [current(page), chosen(page), button(page, 'Change password')]) {
      await expectFingerSize(target);
    }
    await button(page, 'Change password').click();
    await expect(current(page)).toHaveAttribute('aria-invalid', 'true');
    await expectAccessible(page);

    await page.route(PASSWORD, (route) => route.abort(), { times: 1 });
    await change(page, account.password, NEW);
    await expect(alert(page)).toBeVisible();
    await expect(status(page)).toHaveText(UNSURE);
    await expectAccessible(page);
    await fits();
    await change(page, account.password, NEW);
    await expect(status(page)).toHaveText(CHANGED);
    await expectAccessible(page);

    await openAccountMenu(page);
    // The page behind it too, which is not hidden from screen readers.
    await expect(heading(page, 'Settings')).toBeVisible();
    await expectAccessible(page);
    await fits();
    await page.keyboard.press('Escape');
    await page.route(LOGOUT, (route) => route.abort());
    await signOut(page);
    await expectSignOutError(page, /could not be reached/);
    await expectAccessible(page);
    await fits();
  });
}
