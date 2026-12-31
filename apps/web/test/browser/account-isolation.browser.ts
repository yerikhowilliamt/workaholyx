// The session and the cache in the browser: nothing of one account shows under another (V-11.2).
// A test signs in with the page's own fetch, which the web app does not notice, and then loads the
// page or gives it the focus back: the sign-in page would tell every tab at once.
import { expect, type JSHandle, type Page, type Route, test } from '@playwright/test';
import { CLIENT_VERSION, CLIENT_VERSION_HEADER } from '@workaholyx/contracts';
import { accountMenu, expectSignOutError, signOut } from './account-menu';
import { type Account, clientAddress, registeredAccount, verifiedAccount } from './accounts';
import { expectFingerSize } from './finger-size';
import { expectAccessible } from './accessible';
import { webOrigin } from './stack';

test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': clientAddress() });
});

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const signInHeading = (page: Page) => page.getByRole('heading', { name: 'Sign in' });
const ME = '**/api/me';

/** Replaces the session cookie of the whole browser, unnoticed by the web app. */
async function signIn(page: Page, { email, password }: Account): Promise<void> {
  const status = await page.evaluate(async (body) => {
    const headers = { 'Content-Type': 'application/json' };
    return (await fetch('/api/auth/login', { method: 'POST', headers, body })).status;
  }, JSON.stringify({ email, password }));
  expect(status).toBe(200);
}

/**
 * Opens the home page signed in. The cookie comes first: without it the home page redirects, and
 * Firefox gives up a load that starts while a redirect is under way.
 */
async function openAs(page: Page, { name, email, password }: Account): Promise<void> {
  const answer = await page.request.post(`${webOrigin()}/api/auth/login`, {
    headers: { [CLIENT_VERSION_HEADER]: String(CLIENT_VERSION), Origin: webOrigin() },
    data: { email, password },
  });
  expect(answer.status()).toBe(200);
  await page.goto(webOrigin());
  await expect(page.getByText(name)).toBeVisible();
}

/** The API refuses no version yet, so its answer is written here. */
function refuseAsOutdated(route: Route): Promise<void> {
  const code = 'CLIENT_OUTDATED';
  const errors = [{ code, field: null, message: 'Outdated' }];
  return route.fulfill({ status: 409, json: { data: null, errors, code, status: 409 } });
}

/** The person comes back to this tab; resolves when it has read /me again. */
async function focus(page: Page): Promise<void> {
  const answered = page.waitForResponse(ME);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await (await answered).finished();
}

interface Cache {
  getQueryCache(): { getAll(): { queryKey: readonly string[] }[] };
  setQueryData(key: readonly string[], data: unknown): void;
}

/** The cache React holds now, found in its tree: the web app gives no access to it. */
async function cacheOf(page: Page): Promise<JSHandle<Cache>> {
  return page.evaluateHandle(() => {
    interface Fiber {
      memoizedProps: { client?: Cache } | null;
      child: Fiber | null;
      sibling: Fiber | null;
      stateNode: { current: Fiber };
    }
    const find = (fiber: Fiber | null): Cache | undefined => {
      for (let next = fiber; next !== null; next = next.sibling) {
        const client = next.memoizedProps?.client;
        if (client !== undefined && 'getQueryCache' in client) return client;
        const below = find(next.child);
        if (below !== undefined) return below;
      }
      return undefined;
    };
    const key = Object.keys(document).find((name) => name.startsWith('__reactContainer')) ?? '';
    const root = (document as unknown as Record<string, Fiber>)[key];
    const cache = find(root?.stateNode.current ?? null);
    if (cache === undefined) throw new Error('The page holds no cache.');
    return cache;
  });
}

const entries = (cache: JSHandle<Cache>) =>
  cache.evaluate((client) => client.getQueryCache().getAll().length);

test("drops account A's late answer after B signed in, from the page and the cache", async ({
  page,
  context,
}) => {
  const [a, b] = [await verifiedAccount('Person A'), await verifiedAccount('Person B')];
  await openAs(page, a);
  const cacheOfA = await cacheOf(page);
  await cacheOfA.evaluate((cache) => {
    cache.setQueryData(['user-a', 'account'], 'data of A');
  });
  // The home page's lists of organizations and invitations, and the entry above.
  await expect.poll(() => entries(cacheOfA)).toBe(3);

  // The API has answered for A, but the answer is held on its way to the page.
  const [arrived, released] = [
    Promise.withResolvers<undefined>(),
    Promise.withResolvers<undefined>(),
  ];
  const delivered = Promise.withResolvers<undefined>();
  const hold = async (route: Route) => {
    const response = await route.fetch();
    expect(await response.text()).toContain(a.name);
    arrived.resolve(undefined);
    await released.promise;
    // The page has cancelled the request by then, which the browser may report here.
    await route.fulfill({ response }).catch(() => undefined);
    delivered.resolve(undefined);
  };
  await page.route(ME, hold, { times: 1 });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await arrived.promise;

  // A signs out in another tab and B signs in there.
  const other = await context.newPage();
  await other.goto(webOrigin());
  await signOut(other);
  await expect(signInHeading(other)).toBeVisible();
  // Nobody touched the first tab.
  await expect(signInHeading(page)).toBeVisible();
  await expect(page.getByText(a.name)).toBeHidden();
  await signIn(other, b);
  await focus(page);
  await expect(page.getByText(b.name)).toBeVisible();

  await page.evaluate((name) => {
    const seen = () => document.body.textContent.includes(name);
    Object.assign(window, { sawA: seen() });
    new MutationObserver(() => {
      if (seen()) Object.assign(window, { sawA: true });
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  }, a.name);
  released.resolve(undefined);
  await delivered.promise;
  // One more full round, so that the late answer had its time.
  await focus(page);

  await expect(page.getByText(b.name)).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { sawA: boolean }).sawA)).toBe(false);
  const cacheOfB = await cacheOf(page);
  // Every entry belongs to B.
  const owners = await cacheOfB.evaluate((client) =>
    client
      .getQueryCache()
      .getAll()
      .map(({ queryKey }) => queryKey[0]),
  );
  const { data } = (await (await page.request.get(`${webOrigin()}/api/me`)).json()) as {
    data: { id: string };
  };
  expect(owners).toEqual([data.id, data.id]);
  // Another cache, because the page was built again for B; the one A leaves behind is emptied too.
  expect(await cacheOfA.evaluate((cache, other) => cache === other, cacheOfB)).toBe(false);
  expect(await entries(cacheOfA)).toBe(0);
});

test('shows the other account when the tab gets the focus back', async ({ page }) => {
  const [a, b] = [await verifiedAccount('Person A'), await registeredAccount('Person B')];
  await openAs(page, a);
  await signIn(page, b);
  await focus(page);
  // B has not verified the address yet, which has its own page.
  await expect(page.getByText(b.email)).toBeVisible();
  await expect(page).toHaveURL(`${webOrigin()}/check-email`);
  await expect(page.getByText(a.name)).toBeHidden();
});

test('takes the toasts of an account away with it', async ({ page, context }) => {
  await openAs(page, await verifiedAccount());
  const other = await context.newPage();
  await other.goto(webOrigin());
  await page.goto(`${webOrigin()}/design-system`);
  const text = page.getByText('The change was not saved');
  // Until the page has been taken over by React, a click does nothing.
  await expect(async () => {
    await button(page, 'Error toast').click();
    await expect(text.first()).toBeVisible({ timeout: 500 });
  }).toPass();
  // Under the pointer it does not time out by itself.
  await text.first().hover();
  const shown = await text.first().elementHandle();

  await signOut(other);
  await expect.poll(() => shown.evaluate((toast) => toast.isConnected)).toBe(false);
  // Raised after the page was built again, so an old toast would be back before it.
  await button(page, 'Success toast').click();
  await expect(page.getByText('Invitation accepted')).toBeVisible();
  await expect(text).toHaveCount(0, { timeout: 1 });
});

for (const [name, fail] of [
  ['no answer', (route: Route) => route.abort()],
  // What the web app's proxy answers when the API is down.
  ['a 500 in plain text', (route: Route) => route.fulfill({ status: 500, body: 'Error' })],
] as const) {
  test(`says that the server is not reached, not that nobody is signed in: ${name}`, async ({
    page,
  }) => {
    const account = await verifiedAccount();
    await openAs(page, account);
    await page.route(ME, fail);
    await page.reload();
    await expect(page.getByRole('main').getByRole('alert')).toBeVisible();
    await expect(page).toHaveURL(`${webOrigin()}/`);
    await expect(signInHeading(page)).toBeHidden();

    // The button that had the focus goes away, so the heading of the page takes it.
    const heading = page.getByRole('heading', { name: 'Welcome' });
    await button(page, 'Try again').press('Enter');
    await expect(button(page, 'Try again')).not.toHaveAttribute('aria-busy');
    await expect(button(page, 'Try again')).toBeFocused();
    await page.unroute(ME);
    await button(page, 'Try again').press('Enter');
    await expect(page.getByText(account.name)).toBeVisible();
    await expect(heading).toBeFocused();

    await page.route(ME, fail);
    await page.reload();
    await button(page, 'Try again').focus();
    await page.unroute(ME);
    await focus(page);
    await expect(page.getByText(account.name)).toBeVisible();
    await expect(heading).toBeFocused();
  });
}

test('an outdated version shows the banner, stops changes and keeps the page', async ({ page }) => {
  await openAs(page, await verifiedAccount());
  let changes = 0;
  await page.route('**/api/auth/logout', (route) => {
    changes += 1;
    return refuseAsOutdated(route);
  });
  // Stands for a form with typed text: it is lost when React builds the page again.
  await page.getByRole('main').evaluate((main) => {
    main.append(Object.assign(document.createElement('input'), { value: 'typed text' }));
  });

  const banner = page.getByText(
    'A new version is available. Save or copy your draft, then reload.',
  );
  await signOut(page);
  await expect(banner).toBeVisible();
  await signOut(page);
  await expectSignOutError(page, /Reload the page/);
  expect(changes).toBe(1);
  await expect(page.getByRole('main').getByRole('textbox')).toHaveValue('typed text');

  await button(page, 'Reload').click();
  await expect(banner).toBeHidden();
  await expect(accountMenu(page)).toBeVisible();
});

for (const scheme of ['dark', 'light'] as const) {
  test(`is accessible in every state, on a phone too: ${scheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await openAs(page, await verifiedAccount());
    await page.route('**/api/auth/logout', (route) => route.fulfill({ status: 503, body: '' }));
    await signOut(page);
    await expectSignOutError(page, /not available right now/);
    await expectAccessible(page);

    await page.setViewportSize({ width: 390, height: 844 });
    await expectAccessible(page);
    await expectFingerSize(accountMenu(page));
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

    await page.unroute('**/api/auth/logout');
    await page.route('**/api/auth/logout', refuseAsOutdated);
    await signOut(page);
    await expect(button(page, 'Reload')).toBeVisible();
    await expectSignOutError(page, /Reload the page/);
    await expectAccessible(page);
    expect((await button(page, 'Reload').boundingBox())?.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await page.setViewportSize({ width: 1280, height: 720 });
    await expectAccessible(page);
    await page.setViewportSize({ width: 390, height: 844 });

    await page.route(ME, (route) => route.abort());
    await page.reload();
    await button(page, 'Try again').focus();
    await page.unroute(ME);
    await expectAccessible(page);
    await page.keyboard.press('Enter');
    await expect(accountMenu(page)).toBeVisible();
  });
}
