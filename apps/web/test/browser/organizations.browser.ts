// Organizations: the list on the home page, creating, reading and changing one, and what an address
// that must not open looks like. Nothing is stood in for, except where a test says so.
import { expect, type Page, type Route, test } from '@playwright/test';
import { expectAccessible } from './accessible';
import { accountMenu, signOut } from './account-menu';
import { clientAddress, verifiedAccount } from './accounts';
import { expectFingerSize } from './finger-size';
import { endSession, sessionOf } from './google-stand-in';
import {
  button,
  changes,
  comeBack,
  comeBackAndRead,
  createEnded,
  heading,
  holdAnswer,
  holdCreate,
  insertedOrganization,
  insertOrganizations,
  link,
  LIST,
  main,
  open,
  openAs,
  received,
  refuse,
  setAccess,
  setDescription,
  setName,
} from './organizations';
import { webOrigin } from './stack';

test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': clientAddress() });
});

const ME = '**/api/me';
const rows = (page: Page) =>
  page.getByRole('list', { name: 'Organizations' }).getByRole('listitem');
const name = (page: Page) => page.getByLabel('Name', { exact: true });
const description = (page: Page) => page.getByLabel('Description (optional)', { exact: true });
const MAY_EXIST = /the organization may exist already/;
const numbered = (count: number) =>
  Array.from({ length: count }, (_, index) => `Organization ${String(index + 1)}`);

/** Goes to the home page without a page load, which would forget what the form keeps. */
async function leaveForm(page: Page): Promise<void> {
  await main(page).getByRole('link', { name: 'Organizations' }).click();
  await expect(heading(page, 'Welcome')).toBeVisible();
}

async function backToForm(page: Page): Promise<void> {
  await link(page, 'New organization').first().click();
  await expect(name(page)).toBeVisible();
}

async function create(page: Page, organization: string): Promise<void> {
  await name(page).fill(organization);
  await button(page, 'Create organization').click();
}

/** What another tab sends when it has changed the session. */
async function hearFromAnotherTab(page: Page): Promise<void> {
  const other = await page.context().newPage();
  await open(other, '/no-such-page');
  await other.evaluate(() => {
    new BroadcastChannel('workaholyx-session').postMessage('session changed');
  });
  await other.close();
}

test.describe('the list', () => {
  test("lists every organization with the person's role", async ({ page }) => {
    const account = await verifiedAccount();
    await insertedOrganization({ member: account, name: 'Owned' });
    const joined = await insertedOrganization({ member: account, name: 'Joined', role: 'MEMBER' });
    await openAs(page, account, '/');
    await expect(rows(page)).toHaveText(['OwnedOwner', 'JoinedMember']);
    await link(page, 'Joined').click();
    await expect(page).toHaveURL(`${webOrigin()}/organizations/${joined}`);
    await expect(heading(page, 'Joined')).toBeFocused();
    await expect(main(page).getByText('Your role: Member')).toBeVisible();
  });

  test('shows the way to create the first organization', async ({ page }) => {
    await openAs(page, await verifiedAccount(), '/');
    await expect(page.getByRole('heading', { name: 'No organizations yet' })).toBeVisible();
    await expect(rows(page)).toHaveCount(0);
    // One way, not two.
    await expect(link(page, 'New organization')).toHaveCount(1);
    await link(page, 'New organization').click();
    await expect(heading(page, 'New organization')).toBeFocused();
  });

  test('reads 120 organizations to the end', async ({ page }) => {
    const account = await verifiedAccount();
    const names = Array.from({ length: 120 }, (_, index) => `Organization ${String(index + 1)}`);
    await insertOrganizations(account, names);
    await openAs(page, account, '/');
    await expect(rows(page)).toHaveCount(50);
    await button(page, 'Load more').click();
    await expect(rows(page)).toHaveCount(100);
    await expect(rows(page).nth(50)).toBeFocused();
    await button(page, 'Load more').click();
    await expect(rows(page)).toHaveCount(120);
    await expect(rows(page).nth(100)).toBeFocused();
    await expect(button(page, 'Load more')).toHaveCount(0);
    await expect(rows(page).getByRole('link')).toHaveText(names);
  });

  // The answers without a right `meta` are written here: the API never gives one.
  for (const [what, meta] of [
    ['without its meta', undefined],
    ['whose meta contradicts itself', { nextCursor: null, hasMore: true, limit: 50 }],
  ] as const) {
    test(`never takes a list ${what} for complete`, async ({ page }) => {
      const account = await verifiedAccount();
      await insertedOrganization({ member: account, name: 'Acme' });
      await page.route(LIST, async (route) => {
        const response = await route.fetch();
        await route.fulfill({ response, json: { ...((await response.json()) as object), meta } });
      });
      await openAs(page, account, '/');
      await expect(main(page).getByRole('alert')).toHaveText(
        'Something went wrong. Please try again.',
      );
      await expect(page.getByRole('heading', { name: 'No organizations yet' })).toHaveCount(0);
      await page.unroute(LIST);
      await button(page, 'Try again').click();
      await expect(rows(page)).toHaveText(['AcmeOwner']);
      await expect(main(page).getByRole('alert')).toHaveCount(0);
    });
  }

  test('keeps the rows when a later read fails', async ({ page }) => {
    const account = await verifiedAccount();
    await insertedOrganization({ member: account, name: 'Acme' });
    await openAs(page, account, '/');
    await expect(rows(page)).toHaveCount(1);
    await page.route(LIST, (route) => refuse(route, 429, 'RATE_LIMITED'));
    await comeBack(page);
    await expect(main(page).getByRole('alert')).toContainText('Too many attempts');
    await expect(rows(page)).toHaveCount(1);
  });

  test('shows why the next page could not be read, and reads it at the next try', async ({
    page,
  }) => {
    const account = await verifiedAccount();
    await insertOrganizations(
      account,
      Array.from({ length: 51 }, (_, index) => `Organization ${String(index + 1)}`),
    );
    await openAs(page, account, '/');
    await expect(rows(page)).toHaveCount(50);
    await page.route(`${LIST}?*`, (route) => refuse(route, 429, 'RATE_LIMITED'));
    await button(page, 'Load more').click();
    // It stands above the rows, far from the button.
    await expect(main(page).getByRole('alert')).toBeInViewport();
    await expect(main(page).locator('[tabindex="-1"]:has([role="alert"])')).toBeFocused();
    await expect(rows(page)).toHaveCount(50);
    await page.unroute(`${LIST}?*`);
    await button(page, 'Load more').click();
    await expect(rows(page)).toHaveCount(51);
    await expect(rows(page).last()).toBeFocused();
    await expect(main(page).getByRole('alert')).toHaveCount(0);
  });

  test('ends a read of the whole list before it reads the next page', async ({ page }) => {
    const account = await verifiedAccount();
    const [first = ''] = await insertOrganizations(account, numbered(60));
    await openAs(page, account, '/');
    await expect(rows(page)).toHaveCount(50);
    await setName(first, 'New name');
    const answer = await holdAnswer(page, LIST, 'GET');
    await comeBack(page);
    await answer.arrived;
    await button(page, 'Load more').click();
    await expect(button(page, 'Load more')).toHaveAttribute('aria-busy', 'true');
    await answer.release();
    await expect(rows(page)).toHaveCount(60);
    await expect(rows(page).first()).toHaveText('New nameOwner');
    await expect(rows(page).nth(50)).toBeFocused();
  });

  test('reads the whole list again when that had failed before the next page', async ({ page }) => {
    const account = await verifiedAccount();
    const [first = ''] = await insertOrganizations(account, numbered(60));
    await openAs(page, account, '/');
    await expect(rows(page)).toHaveCount(50);
    await setName(first, 'New name');
    await page.route(LIST, (route) => refuse(route, 429, 'RATE_LIMITED'));
    await comeBack(page);
    await expect(main(page).getByRole('alert')).toBeVisible();
    // Not a page of new rows below old ones.
    await button(page, 'Load more').click();
    await expect(main(page).locator('[tabindex="-1"]:has([role="alert"])')).toBeFocused();
    await expect(rows(page)).toHaveCount(50);
    await page.unroute(LIST);
    await button(page, 'Load more').click();
    await expect(rows(page)).toHaveCount(60);
    await expect(rows(page).first()).toHaveText('New nameOwner');
    await expect(main(page).getByRole('alert')).toHaveCount(0);
  });

  test('keeps the focus in the list when there is no next page any more', async ({ page }) => {
    const account = await verifiedAccount();
    const [first = ''] = await insertOrganizations(account, numbered(51));
    await openAs(page, account, '/');
    await expect(rows(page)).toHaveCount(50);
    await setAccess(first, account, 'ENDED');
    const answer = await holdAnswer(page, LIST, 'GET');
    await comeBack(page);
    await answer.arrived;
    await button(page, 'Load more').click();
    await answer.release();
    await expect(button(page, 'Load more')).toHaveCount(0);
    await expect(rows(page)).toHaveCount(50);
    await expect(rows(page).last()).toHaveText('Organization 51Owner');
    await expect(rows(page).last()).toBeFocused();
  });

  test('asks for no further page after the list is left', async ({ page }) => {
    const account = await verifiedAccount();
    await insertOrganizations(account, numbered(51));
    await openAs(page, account, '/');
    const next = await holdAnswer(page, `${LIST}?*`, 'GET');
    await button(page, 'Load more').click();
    await next.arrived;
    const requests = await received(async () => {
      await link(page, 'Organization 1').click();
      await expect(heading(page, 'Organization 1')).toBeVisible();
      await next.release();
      await comeBackAndRead(page, `${LIST}/*`);
    });
    expect(requests).not.toContain('GET /organizations');
  });

  for (const [what, answered] of [
    ['arrives', false],
    ['fails', true],
  ] as const) {
    test(`leaves the focus where the person has moved it when the next page ${what}`, async ({
      page,
    }) => {
      const account = await verifiedAccount();
      await insertOrganizations(account, numbered(51));
      await openAs(page, account, '/');
      const released = Promise.withResolvers<undefined>();
      await page.route(`${LIST}?*`, async (route) => {
        await released.promise;
        await (answered ? refuse(route, 429, 'RATE_LIMITED') : route.fallback());
      });
      await button(page, 'Load more').click();
      await link(page, 'New organization').focus();
      released.resolve(undefined);
      if (answered) await expect(main(page).getByRole('alert')).toBeVisible();
      else await expect(rows(page)).toHaveCount(51);
      await expect(link(page, 'New organization')).toBeFocused();
    });
  }

  test('stays where the person is when an error above the rows goes away by itself', async ({
    page,
  }) => {
    const account = await verifiedAccount();
    await insertOrganizations(account, numbered(50));
    await openAs(page, account, '/');
    await expect(rows(page)).toHaveCount(50);
    const alert = main(page).getByRole('alert');
    for (const again of ['by itself', 'by the button']) {
      await page.route(LIST, (route) => refuse(route, 429, 'RATE_LIMITED'));
      await comeBack(page);
      await expect(alert).toBeVisible();
      await page.unroute(LIST);
      if (again === 'by itself') {
        await page.evaluate(() => {
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        });
        await rows(page).last().scrollIntoViewIfNeeded();
        await comeBack(page);
        await expect(alert).toHaveCount(0);
        await expect(rows(page).last()).toBeInViewport();
        await expect(heading(page, 'Welcome')).not.toBeFocused();
      } else {
        // The button had the focus and is gone.
        await button(page, 'Try again').click();
        await expect(alert).toHaveCount(0);
        await expect(heading(page, 'Welcome')).toBeFocused();
      }
    }
  });

  // V-11.2 with real data.
  test('never shows a late list of A to B', async ({ page, context }) => {
    const [a, b] = [await verifiedAccount('Person A'), await verifiedAccount('Person B')];
    await insertedOrganization({ member: a, name: 'Secret of A' });
    await insertedOrganization({ member: b, name: 'Acme of B' });
    const answer = await holdAnswer(page, LIST, 'GET');
    await openAs(page, a, '/');
    await answer.arrived;
    await sessionOf(context, b);
    await hearFromAnotherTab(page);
    await expect(rows(page)).toHaveText(['Acme of BOwner']);
    await page.evaluate(() => {
      new MutationObserver(() => {
        if (document.body.textContent.includes('Secret of A')) {
          Object.assign(window, { sawA: true });
        }
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await answer.release();
    // One more full round, so that the late answer had its time.
    const again = page.waitForResponse(LIST);
    await comeBack(page);
    await (await again).finished();
    await expect(rows(page)).toHaveText(['Acme of BOwner']);
    expect(await page.evaluate(() => 'sawA' in window)).toBe(false);
  });
});

test.describe('reads again', () => {
  test('when the tab is visible again: every page of a list that was open', async ({ page }) => {
    const account = await verifiedAccount();
    await insertOrganizations(
      account,
      Array.from({ length: 51 }, (_, index) => `Organization ${String(index + 1)}`),
    );
    await openAs(page, account, '/');
    await button(page, 'Load more').click();
    await expect(rows(page)).toHaveCount(51);
    await insertedOrganization({ member: account, name: 'Newest' });
    await comeBack(page);
    await expect(rows(page)).toHaveCount(52);
    await expect(rows(page).last()).toHaveText('NewestOwner');
  });

  test('when the network returns', async ({ page, context }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: 'Acme' });
    await openAs(page, account, `/organizations/${id}`);
    await expect(main(page).getByText('No description.')).toBeVisible();
    await context.setOffline(true);
    await setDescription(id, 'Written meanwhile');
    await context.setOffline(false);
    await expect(main(page).getByText('Written meanwhile')).toBeVisible();
  });

  test('an open organization, when the access has ended', async ({ page }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: 'Acme', role: 'MEMBER' });
    await openAs(page, account, `/organizations/${id}`);
    await expect(heading(page, 'Acme')).toBeVisible();
    await setAccess(id, account, 'DEACTIVATED');
    await comeBack(page);
    await expect(heading(page, 'Access suspended')).toBeVisible();
    await expect(main(page)).not.toContainText('Acme');
    await setAccess(id, account, 'ACTIVE');
    await comeBack(page);
    await expect(heading(page, 'Acme')).toBeVisible();
    await setAccess(id, account, 'ENDED');
    await comeBack(page);
    await expect(heading(page, 'Page not found')).toBeVisible();
  });

  test('a suspended organization, which stays so until a read says otherwise', async ({ page }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: 'Acme' });
    const url = `${LIST}/${id}`;
    await openAs(page, account, `/organizations/${id}/settings`);
    await setAccess(id, account, 'DEACTIVATED');
    await comeBack(page);
    await expect(heading(page, 'Access suspended')).toBeFocused();
    await page.route(url, (route) => refuse(route, 429, 'RATE_LIMITED'));
    await comeBackAndRead(page, url);
    await expect(heading(page, 'Access suspended')).toBeVisible();
    await expect(main(page)).not.toContainText('Acme');
    await expect(name(page)).toHaveCount(0);
    await page.unroute(url);
    await setAccess(id, account, 'ACTIVE');
    await comeBack(page);
    await expect(heading(page, 'Acme')).toBeVisible();
  });

  for (const [access, refusal] of [
    ['DEACTIVATED', 'Access suspended'],
    ['ENDED', 'Page not found'],
  ] as const) {
    test(`an organization opened again after "${refusal}"`, async ({ page }) => {
      const account = await verifiedAccount();
      const id = await insertedOrganization({ member: account, name: 'Acme', role: 'MEMBER' });
      const url = `${LIST}/${id}`;
      await openAs(page, account, `/organizations/${id}`);
      await expect(heading(page, 'Acme')).toBeVisible();
      await setAccess(id, account, access);
      await comeBack(page);
      await expect(heading(page, refusal)).toBeFocused();
      await setAccess(id, account, 'ACTIVE');
      await link(page, 'Go to the start page').click();
      const answer = await holdAnswer(page, url, 'GET');
      await link(page, 'Acme').click();
      await answer.arrived;
      // Neither what was read before nor the refusal, until the API has said.
      await expect(main(page).getByRole('status', { name: 'Loading' })).toBeVisible();
      await expect(page.getByRole('heading', { level: 1 })).toHaveCount(0);
      await expect(main(page)).not.toContainText('Acme');
      await answer.release();
      await expect(heading(page, 'Acme')).toBeFocused();
    });
  }

  for (const [what, access, refusal] of [
    ['a 404', 'ENDED', 'Page not found'],
    ['a suspension', 'DEACTIVATED', 'Access suspended'],
  ] as const) {
    test(`an organization whose first read after ${what} fails`, async ({ page }) => {
      const account = await verifiedAccount();
      const id = await insertedOrganization({ member: account, name: 'Acme', role: 'MEMBER' });
      const url = `${LIST}/${id}`;
      await openAs(page, account, `/organizations/${id}`);
      await expect(heading(page, 'Acme')).toBeVisible();
      await setAccess(id, account, access);
      await comeBack(page);
      await expect(heading(page, refusal)).toBeVisible();
      await setAccess(id, account, 'ACTIVE');
      await link(page, 'Go to the start page').click();
      await page.route(url, (route) => refuse(route, 429, 'RATE_LIMITED'));
      await link(page, 'Acme').click();
      await expect(main(page).getByRole('alert')).toContainText('Too many attempts');
      await expect(heading(page, refusal)).toHaveCount(0);
      await page.unroute(url);
      await button(page, 'Try again').click();
      await expect(heading(page, 'Acme')).toBeFocused();
    });
  }

  for (const [access, refusal] of [
    ['DEACTIVATED', 'Access suspended'],
    ['ENDED', 'Page not found'],
  ] as const) {
    test(`an organization refused again after the clock was set back: "${refusal}"`, async ({
      page,
    }) => {
      const account = await verifiedAccount();
      const id = await insertedOrganization({ member: account, name: 'Acme', role: 'MEMBER' });
      await openAs(page, account, `/organizations/${id}`);
      await expect(heading(page, 'Acme')).toBeVisible();
      await setAccess(id, account, access);
      await comeBack(page);
      await expect(heading(page, refusal)).toBeVisible();
      await setAccess(id, account, 'ACTIVE');
      await link(page, 'Go to the start page').click();
      await expect(link(page, 'Acme')).toBeVisible();
      await setAccess(id, account, access);
      // What the first visit read now lies in the future.
      await page.clock.setSystemTime(Date.now() - 24 * 60 * 60 * 1000);
      await link(page, 'Acme').click();
      await expect(heading(page, refusal)).toBeVisible();
    });
  }

  test('does not show the failure of an earlier visit while it reads again', async ({ page }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: 'Acme', role: 'MEMBER' });
    const url = `${LIST}/${id}`;
    await openAs(page, account, `/organizations/${id}`);
    await expect(heading(page, 'Acme')).toBeVisible();
    await setAccess(id, account, 'DEACTIVATED');
    await comeBack(page);
    await expect(heading(page, 'Access suspended')).toBeVisible();
    await page.route(url, (route) => refuse(route, 429, 'RATE_LIMITED'));
    await comeBackAndRead(page, url);
    await setAccess(id, account, 'ACTIVE');
    await page.unroute(url);
    await link(page, 'Go to the start page').click();
    const answer = await holdAnswer(page, url, 'GET');
    await link(page, 'Acme').click();
    await answer.arrived;
    await expect(main(page).getByRole('status', { name: 'Loading' })).toBeVisible();
    await expect(main(page).getByRole('alert')).toHaveCount(0);
    await answer.release();
    await expect(heading(page, 'Acme')).toBeFocused();
  });

  test('keeps a suspended organization closed when a save is answered late', async ({ page }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: 'Acme' });
    const url = `${LIST}/${id}`;
    await openAs(page, account, `/organizations/${id}/settings`);
    await name(page).fill('Acme Studio');
    const saved = await holdAnswer(page, url, 'PATCH');
    await button(page, 'Save changes').click();
    await saved.arrived;
    await setAccess(id, account, 'DEACTIVATED');
    await comeBack(page);
    await expect(heading(page, 'Access suspended')).toBeVisible();
    // The read after the save fails, so nothing but the save's own answer could bring it back.
    await page.route(url, (route) => refuse(route, 429, 'RATE_LIMITED'));
    await saved.release();
    await comeBackAndRead(page, url);
    await expect(heading(page, 'Access suspended')).toBeVisible();
    await expect(main(page)).not.toContainText('Acme');
  });

  test('an open organization, and says so when that fails, without touching the form', async ({
    page,
  }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: 'Acme' });
    const url = `${LIST}/${id}`;
    await openAs(page, account, `/organizations/${id}/settings`);
    await description(page).fill('Not saved yet');
    await page.route(url, (route) => refuse(route, 429, 'RATE_LIMITED'));
    await comeBack(page);
    await expect(main(page).getByRole('alert')).toContainText('Too many attempts');
    await expect(heading(page, 'Acme')).toBeVisible();
    await expect(description(page)).toHaveValue('Not saved yet');
    await expect(description(page)).toBeFocused();
    await expectAccessible(page);
    await page.unroute(url);
    await setName(id, 'New name');
    await button(page, 'Try again').click();
    await expect(heading(page, 'New name')).toBeFocused();
    await expect(main(page).getByRole('alert')).toHaveCount(0);
    await expect(description(page)).toHaveValue('Not saved yet');
  });

  test('with one "Try again", all of the page that failed', async ({ page }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: 'Acme' });
    await openAs(page, account, '/');
    await expect(link(page, 'Acme')).toBeVisible();
    // The list of the page before failed as well, and nobody sees it any more.
    await page.route(LIST, (route) => refuse(route, 429, 'RATE_LIMITED'));
    await comeBackAndRead(page, LIST);
    await link(page, 'Acme').click();
    await expect(heading(page, 'Acme')).toBeVisible();
    const urls = [`${LIST}/${id}`, `${LIST}/${id}/workspaces`];
    for (const url of urls) await page.route(url, (route) => refuse(route, 429, 'RATE_LIMITED'));
    for (const url of urls) await comeBackAndRead(page, url);
    for (const url of [LIST, ...urls]) await page.unroute(url);
    const reads = await received(async () => {
      // The one above the page; the list of workspaces has its own.
      await button(page, 'Try again').first().click();
      await expect(main(page).getByRole('alert')).toHaveCount(0);
    });
    expect(reads.sort()).toEqual([
      `GET /organizations/${id}`,
      `GET /organizations/${id}/workspaces`,
    ]);
  });

  test('after a change that was refused', async ({ page }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: 'Acme' });
    await openAs(page, account, `/organizations/${id}/settings`);
    await name(page).fill('Acme Studio');
    await setAccess(id, account, 'DEACTIVATED');
    await button(page, 'Save changes').click();
    await expect(heading(page, 'Access suspended')).toBeVisible();
  });
});

test.describe('creating', () => {
  test('creates an organization and opens it as its Owner', async ({ page }) => {
    await openAs(page, await verifiedAccount(), '/');
    await link(page, 'New organization').click();
    await name(page).fill('  Acme  ');
    await description(page).fill('Makes everything.\nSince 1950.');
    await button(page, 'Create organization').click();
    await expect(page).toHaveURL(/\/organizations\/[0-9a-f-]{36}$/);
    await expect(heading(page, 'Acme')).toBeFocused();
    await expect(main(page).getByText('Your role: Owner')).toBeVisible();
    await expect(main(page).getByText('Makes everything.')).toHaveText(
      'Makes everything.\nSince 1950.',
    );
    // The form is not in the history: it would offer to create it again.
    await page.goBack();
    await expect(page).toHaveURL(`${webOrigin()}/`);
    await expect(rows(page)).toHaveText(['AcmeOwner']);
  });

  test('points at a refused field, and sends nothing that is not valid', async ({ page }) => {
    await openAs(page, await verifiedAccount(), '/organizations/new');
    const requests = await received(async () => {
      await name(page).fill('   ');
      await description(page).fill('x'.repeat(1001));
      await button(page, 'Create organization').click();
      await expect(name(page)).toBeFocused();
      await expect(name(page)).toHaveAccessibleDescription(/at most 100 characters/);
      await expect(description(page)).toHaveAccessibleDescription(/at most 1,000 characters/);
    });
    expect(changes(requests)).toEqual([]);
    // The page checks with the API's own schema, so a refusal by the API is written here.
    await page.route(LIST, (route) => refuse(route, 400, 'VALIDATION_ERROR', 'body.name'));
    await name(page).fill('Acme');
    await description(page).fill('');
    await button(page, 'Create organization').click();
    await expect(name(page)).toHaveAccessibleDescription(/at most 100 characters/);
    await expect(description(page)).not.toHaveAttribute('aria-invalid');
    await expect(name(page)).toHaveValue('Acme');
    // A refusal is an answer: nothing was created.
    await expect(main(page).getByText(MAY_EXIST)).toHaveCount(0);
  });

  // The API creates it; what the page gets is written here.
  for (const [what, answer] of [
    ['no answer', (route: Route) => route.abort()],
    ['a 500', (route: Route) => refuse(route, 500, 'INTERNAL_ERROR')],
  ] as const) {
    test(`says that it may exist after ${what}, reads the list and sends nothing again`, async ({
      page,
    }) => {
      const account = await verifiedAccount();
      await insertedOrganization({ member: account, name: 'Older' });
      await openAs(page, account, '/organizations/new');
      await page.route(LIST, async (route) => {
        if (route.request().method() !== 'POST') return route.fallback();
        await route.fetch();
        await answer(route);
      });
      const requests = await received(async () => {
        await name(page).fill('Acme');
        await button(page, 'Create organization').click();
        await expect(main(page).getByText(MAY_EXIST)).toBeVisible();
        // Nothing says "try again" before the person has looked.
        await expect(main(page).getByRole('alert')).toHaveText(
          'We could not find out whether the organization was created.',
        );
        await expect(main(page)).not.toContainText(/try again/i);
        await expect(rows(page)).toHaveText(['OlderOwner', 'AcmeOwner']);
        await comeBack(page);
        await expect(rows(page)).toHaveCount(2);
      });
      expect(changes(requests)).toEqual(['POST /organizations']);
      await expect(page).toHaveURL(`${webOrigin()}/organizations/new`);
      await expect(name(page)).toHaveValue('Acme');

      // A refusal of the next request says nothing about this one.
      await page.unroute(LIST);
      await page.route(LIST, (route) =>
        route.request().method() === 'POST' ? refuse(route, 429, 'RATE_LIMITED') : route.fallback(),
      );
      await button(page, 'Create organization').click();
      await expect(main(page).getByRole('alert')).toContainText('Too many attempts');
      await expect(main(page).getByText(MAY_EXIST)).toBeVisible();

      // The warning ends when the person leaves the page.
      await main(page).getByRole('link', { name: 'Organizations' }).click();
      await link(page, 'New organization').click();
      await expect(name(page)).toBeVisible();
      await expect(main(page).getByText(MAY_EXIST)).toHaveCount(0);
    });
  }

  test('still says so after the page was built again, but not to another account', async ({
    page,
    context,
  }) => {
    const [a, b] = [await verifiedAccount('Person A'), await verifiedAccount('Person B')];
    await openAs(page, a, '/organizations/new');
    const answer = await holdAnswer(page, LIST, 'POST');
    await name(page).fill('Acme of A');
    await button(page, 'Create organization').click();
    await answer.arrived;
    await hearFromAnotherTab(page);
    await expect(main(page).getByText(MAY_EXIST)).toBeVisible();
    await expect(name(page)).toHaveValue('');
    await expect(rows(page)).toHaveText(['Acme of AOwner']);
    await answer.release();

    await sessionOf(context, b);
    await hearFromAnotherTab(page);
    await expect(accountMenu(page)).toHaveAccessibleName('Account menu, PB');
    await expect(name(page)).toBeVisible();
    await expect(main(page).getByText(MAY_EXIST)).toHaveCount(0);
    await expect(main(page)).not.toContainText('Acme of A');
  });

  // The answers to the change are written here; the read of `/me` before it is held.
  for (const [what, answer, warned] of [
    ['refused', (route: Route) => refuse(route, 429, 'RATE_LIMITED'), false],
    ['lost', (route: Route) => route.abort(), true],
  ] as const) {
    test(`knows at the next visit what came of a request that was ${what}`, async ({ page }) => {
      await openAs(page, await verifiedAccount(), '/organizations/new');
      await page.route(LIST, (route) =>
        route.request().method() === 'POST' ? answer(route) : route.fallback(),
      );
      const me = await holdAnswer(page, ME, 'GET');
      await name(page).fill('Acme');
      await button(page, 'Create organization').click();
      await me.arrived;
      await main(page).getByRole('link', { name: 'Organizations' }).click();
      await expect(heading(page, 'Welcome')).toBeVisible();
      const sent = page.waitForRequest((request) => request.method() === 'POST');
      await me.release();
      await sent;
      // The change has ended when the list was read again after it.
      await page.waitForResponse(LIST);
      await link(page, 'New organization').first().click();
      await expect(name(page)).toBeVisible();
      await expect(main(page).getByText(MAY_EXIST)).toHaveCount(warned ? 1 : 0);
    });
  }

  test('warns at the next visit when the answer was lost after the person had left', async ({
    page,
  }) => {
    await openAs(page, await verifiedAccount(), '/organizations/new');
    const [arrived, left] = [
      Promise.withResolvers<undefined>(),
      Promise.withResolvers<undefined>(),
    ];
    await page.route(LIST, async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      arrived.resolve(undefined);
      await left.promise;
      await route.abort();
    });
    await name(page).fill('Acme');
    await button(page, 'Create organization').click();
    await arrived.promise;
    await main(page).getByRole('link', { name: 'Organizations' }).click();
    await expect(heading(page, 'Welcome')).toBeVisible();
    const again = page.waitForResponse(LIST);
    left.resolve(undefined);
    await again;
    await link(page, 'New organization').first().click();
    await expect(main(page).getByText(MAY_EXIST)).toBeVisible();
  });

  // What was read before the change ended is not left standing, also when the list was never read
  // before: the read under way is given up and a new one made.
  for (const answer of ['delivered', 'lost'] as const) {
    test(`shows the new organization in a list first read while it was made, its answer ${answer}`, async ({
      page,
    }) => {
      await openAs(page, await verifiedAccount(), '/organizations/new');
      const [arrived, left] = [
        Promise.withResolvers<undefined>(),
        Promise.withResolvers<undefined>(),
      ];
      // The first read reaches the API before the organization is there; its answer waits.
      const early = await holdAnswer(page, LIST, 'GET');
      await page.route(LIST, async (route) => {
        if (route.request().method() !== 'POST') return route.fallback();
        arrived.resolve(undefined);
        await left.promise;
        const made = await route.fetch();
        await (answer === 'delivered' ? route.fulfill({ response: made }) : route.abort());
      });
      await name(page).fill('Acme');
      await button(page, 'Create organization').click();
      await arrived.promise;
      await main(page).getByRole('link', { name: 'Organizations' }).click();
      await early.arrived;
      const ended = page.waitForEvent(
        // The types take one event name at a time.
        (answer === 'delivered' ? 'requestfinished' : 'requestfailed') as 'requestfailed',
        (request) => request.method() === 'POST',
      );
      left.resolve(undefined);
      await ended;
      // One turn of the page, so that what follows the answer has run.
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
      await early.release();
      await expect(rows(page)).toHaveText(['AcmeOwner']);
    });
  }

  // The list stands beside the form only after a result nobody has seen; both answers to the form
  // are written here.
  for (const [what, fails] of [
    ['still loads the next page when a change reads the list again meanwhile', false],
    ['ends "Load more" when the list cannot be read again after a change', true],
  ] as const) {
    test(what, async ({ page }) => {
      const account = await verifiedAccount();
      await insertOrganizations(account, numbered(51));
      await openAs(page, account, '/organizations/new');
      await page.route(LIST, (route) =>
        route.request().method() === 'POST' ? route.abort() : route.fallback(),
      );
      await name(page).fill('Acme');
      await button(page, 'Create organization').click();
      await expect(rows(page)).toHaveCount(50);
      await page.unroute(LIST);

      const next = await holdAnswer(page, `${LIST}?*`, 'GET');
      await button(page, 'Load more').click();
      await next.arrived;
      await page.route(LIST, (route) =>
        fails || route.request().method() === 'POST'
          ? refuse(route, 429, 'RATE_LIMITED')
          : route.fallback(),
      );
      const requests: string[] = [];
      page.on('request', (request) => requests.push(new URL(request.url()).search));
      await button(page, 'Create organization').click();
      if (fails) {
        const list = page.getByRole('region', { name: 'Your organizations' });
        await expect(list.getByRole('alert')).toContainText('Too many attempts');
        await expect(button(page, 'Load more')).not.toHaveAttribute('aria-busy');
        await expect(rows(page)).toHaveCount(50);
        expect(requests.filter((query) => query.includes('cursor='))).toEqual([]);
      } else {
        await expect(rows(page)).toHaveCount(51);
        await expect(button(page, 'Load more')).toHaveCount(0);
      }
      await next.release();
    });
  }

  test('forgets a refused request, but not an earlier one without an answer', async ({ page }) => {
    await openAs(page, await verifiedAccount(), '/organizations/new');
    const post = async (answer: (route: Route) => Promise<void>, text: RegExp) => {
      await page.unroute(LIST);
      await page.route(LIST, (route) =>
        route.request().method() === 'POST' ? answer(route) : route.fallback(),
      );
      await name(page).fill('Acme');
      await button(page, 'Create organization').click();
      await expect(main(page).getByRole('alert')).toHaveText(text);
      // Builds the form again.
      await hearFromAnotherTab(page);
      await expect(name(page)).toHaveValue('');
    };
    const refused = (route: Route) => refuse(route, 429, 'RATE_LIMITED');
    await post(refused, /Too many attempts/);
    await expect(main(page).getByText(MAY_EXIST)).toHaveCount(0);
    await post((route) => route.abort(), /could not find out/);
    await expect(main(page).getByText(MAY_EXIST)).toBeVisible();
    await post(refused, /Too many attempts/);
    await expect(main(page).getByText(MAY_EXIST)).toBeVisible();
  });

  test('stays where the person went when the answer comes late', async ({ page }) => {
    await openAs(page, await verifiedAccount(), '/organizations/new');
    const answer = await holdAnswer(page, LIST, 'POST');
    await name(page).fill('Acme');
    await button(page, 'Create organization').click();
    await answer.arrived;
    await main(page).getByRole('link', { name: 'Organizations' }).click();
    await expect(heading(page, 'Welcome')).toBeVisible();
    await answer.release();
    // Read again after the change, wherever the person is.
    await expect(rows(page)).toHaveText(['AcmeOwner']);
    await expect(page).toHaveURL(`${webOrigin()}/`);
  });
  test('warns a person who is back before the answer', async ({ page }) => {
    await openAs(page, await verifiedAccount(), '/organizations/new');
    const request = await holdCreate(page);
    await create(page, 'Acme');
    await request.arrived;
    // Twice: a second visit does not end the note of a request under way either.
    for (let visit = 0; visit < 2; visit += 1) {
      await leaveForm(page);
      await backToForm(page);
      await expect(main(page).getByText(MAY_EXIST)).toBeVisible();
      await expect(main(page).getByText('You have no organizations.')).toBeVisible();
    }
  });

  test('warns a person who is back before /me has answered', async ({ page }) => {
    await openAs(page, await verifiedAccount(), '/organizations/new');
    const me = await holdAnswer(page, ME, 'GET');
    await create(page, 'Acme');
    await me.arrived;
    await leaveForm(page);
    await backToForm(page);
    await expect(main(page).getByText(MAY_EXIST)).toBeVisible();
    await me.release();
    // Sent after all, and the list on this form is read again.
    await expect(rows(page)).toHaveText(['AcmeOwner']);
  });

  for (const [what, end] of [
    ['created', async (route: Route) => route.fulfill({ response: await route.fetch() })],
    ['refused', (route: Route) => refuse(route, 429, 'RATE_LIMITED')],
  ] as const) {
    test(`drops the note once the answer is known: ${what}`, async ({ page }) => {
      await openAs(page, await verifiedAccount(), '/organizations/new');
      const request = await holdCreate(page);
      await create(page, 'Acme');
      await request.arrived;
      await leaveForm(page);
      await backToForm(page);
      await expect(main(page).getByText('You have no organizations.')).toBeVisible();
      const ended = createEnded(page);
      request.end(end);
      await ended;
      if (what === 'created') await expect(rows(page)).toHaveText(['AcmeOwner']);
      // The open form keeps the warning, also when it renders again.
      await button(page, 'Create organization').click();
      await expect(name(page)).toHaveAccessibleDescription(/at most 100 characters/);
      await expect(main(page).getByText(MAY_EXIST)).toBeVisible();

      await leaveForm(page);
      await backToForm(page);
      await expect(main(page).getByText(MAY_EXIST)).toHaveCount(0);
    });
  }

  test('keeps the note of a request that failed after the person left', async ({ page }) => {
    await openAs(page, await verifiedAccount(), '/organizations/new');
    const request = await holdCreate(page);
    await create(page, 'Acme');
    await request.arrived;
    await leaveForm(page);
    await expect(main(page).getByText('No organizations yet')).toBeVisible();
    const ended = createEnded(page);
    request.end((route) => refuse(route, 500, 'INTERNAL_ERROR'));
    await ended;
    await backToForm(page);
    await expect(main(page).getByText(MAY_EXIST)).toBeVisible();
  });

  test('warns after another tab cut off a request that was left', async ({ page }) => {
    await openAs(page, await verifiedAccount(), '/organizations/new');
    const request = await holdCreate(page);
    await create(page, 'Acme');
    await request.arrived;
    await leaveForm(page);
    const me = page.waitForResponse(ME);
    await hearFromAnotherTab(page);
    await me;
    await backToForm(page);
    await expect(main(page).getByText(MAY_EXIST)).toBeVisible();
    // It has ended and the person has seen the warning.
    await leaveForm(page);
    await backToForm(page);
    await expect(main(page).getByText(MAY_EXIST)).toHaveCount(0);
  });

  test("keeps the note through a sign-out and another account's visit", async ({
    page,
    context,
  }) => {
    const [a, b] = [await verifiedAccount('Person A'), await verifiedAccount('Person B')];
    await openAs(page, a, '/organizations/new');
    const request = await holdCreate(page);
    await create(page, 'Acme of A');
    await request.arrived;
    await leaveForm(page);
    await signOut(page);
    await expect(page).toHaveURL(/\/sign-in/);

    await sessionOf(context, b);
    await hearFromAnotherTab(page);
    await expect(accountMenu(page)).toHaveAccessibleName('Account menu, PB');
    await backToForm(page);
    await expect(main(page).getByText(MAY_EXIST)).toHaveCount(0);
    await leaveForm(page);

    await sessionOf(context, a);
    await hearFromAnotherTab(page);
    await expect(accountMenu(page)).toHaveAccessibleName('Account menu, PA');
    await backToForm(page);
    await expect(main(page).getByText(MAY_EXIST)).toBeVisible();
  });

  test('keeps no note of a request that was never sent', async ({ page }) => {
    await openAs(page, await verifiedAccount(), '/organizations/new');
    const [arrived, left] = [
      Promise.withResolvers<undefined>(),
      Promise.withResolvers<undefined>(),
    ];
    await page.route(ME, async (route) => {
      arrived.resolve(undefined);
      await left.promise;
      await route.abort();
    });
    await create(page, 'Acme');
    await arrived.promise;
    await leaveForm(page);
    const failed = page.waitForEvent('requestfailed', (request) =>
      request.url().endsWith('/api/me'),
    );
    left.resolve(undefined);
    await failed;
    await backToForm(page);
    await expect(main(page).getByText(MAY_EXIST)).toHaveCount(0);
  });

  test('keeps no note when somebody else turned out to be signed in', async ({ page, context }) => {
    const [a, b] = [await verifiedAccount('Person A'), await verifiedAccount('Person B')];
    await openAs(page, a, '/organizations/new');
    await sessionOf(context, b);
    await create(page, 'Acme of A');
    await expect(accountMenu(page)).toHaveAccessibleName('Account menu, PB');
    await sessionOf(context, a);
    await hearFromAnotherTab(page);
    await expect(accountMenu(page)).toHaveAccessibleName('Account menu, PA');
    await expect(name(page)).toHaveValue('');
    await expect(main(page).getByText(MAY_EXIST)).toHaveCount(0);
  });

  test('keeps no note over a page load, and none in the browser', async ({ page }) => {
    await openAs(page, await verifiedAccount(), '/organizations/new');
    await page.route(LIST, (route) =>
      route.request().method() === 'POST' ? route.abort() : route.fallback(),
    );
    await create(page, 'Acme');
    await expect(main(page).getByText(MAY_EXIST)).toBeVisible();
    expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
    await page.reload();
    await expect(name(page)).toBeVisible();
    await expect(main(page).getByText(MAY_EXIST)).toHaveCount(0);
  });

  test('leaves no warning behind after two refused requests', async ({ page }) => {
    await openAs(page, await verifiedAccount(), '/organizations/new');
    const refused = (route: Route) => refuse(route, 429, 'RATE_LIMITED');
    const first = await holdCreate(page);
    await create(page, 'Acme');
    await first.arrived;
    await leaveForm(page);
    await backToForm(page);
    await expect(main(page).getByText('You have no organizations.')).toBeVisible();
    const second = await holdCreate(page);
    await create(page, 'Other');
    await second.arrived;
    // The first ends while the second is under way, the second after the person has left.
    const firstEnded = createEnded(page);
    first.end(refused);
    await firstEnded;
    // The second is still under way, so a new visit still warns.
    await leaveForm(page);
    await backToForm(page);
    await expect(main(page).getByText(MAY_EXIST)).toBeVisible();
    await leaveForm(page);
    const secondEnded = createEnded(page);
    second.end(refused);
    await secondEnded;
    await backToForm(page);
    await expect(main(page).getByText(MAY_EXIST)).toHaveCount(0);
  });
});

test.describe('the account guard', () => {
  test('sends nothing for somebody else, and changes to that person', async ({ page, context }) => {
    const [a, b] = [await verifiedAccount('Person A'), await verifiedAccount('Person B')];
    await openAs(page, a, '/organizations/new');
    await name(page).fill('Acme of A');
    await sessionOf(context, b);
    const requests = await received(async () => {
      await button(page, 'Create organization').click();
      await expect(accountMenu(page)).toHaveAccessibleName('Account menu, PB');
      await expect(name(page)).toHaveValue('');
    });
    expect(requests).toContain('GET /me');
    expect(changes(requests)).toEqual([]);
  });

  // The API is well; that it cannot be reached or fails is written here.
  for (const [what, answer] of [
    ['gets no answer', (route: Route) => route.abort()],
    ['fails', (route: Route) => refuse(route, 500, 'INTERNAL_ERROR')],
  ] as const) {
    test(`sends nothing when the read of who is signed in ${what}`, async ({ page }) => {
      await openAs(page, await verifiedAccount(), '/organizations/new');
      await page.route(ME, answer);
      const requests = await received(async () => {
        await name(page).fill('Acme');
        await button(page, 'Create organization').click();
        await expect(main(page).getByRole('alert')).toHaveText(/^Nothing was sent, /);
      });
      expect(changes(requests)).toEqual([]);
      await expect(main(page).getByText(MAY_EXIST)).toHaveCount(0);
      await expect(name(page)).toHaveValue('Acme');
    });
  }

  test('sends one request for a double click, after /me', async ({ page }) => {
    await openAs(page, await verifiedAccount(), '/organizations/new');
    await name(page).fill('Acme');
    const requests = await received(async () => {
      await button(page, 'Create organization').dblclick();
      await expect(heading(page, 'Acme')).toBeVisible();
    });
    expect(requests.slice(0, 2)).toEqual(['GET /me', 'POST /organizations']);
    expect(changes(requests)).toHaveLength(1);
  });

  test('ends at the sign-in page when the session is over', async ({ page, context }) => {
    await openAs(page, await verifiedAccount(), '/organizations/new');
    await name(page).fill('Acme');
    await endSession(context);
    const requests = await received(async () => {
      await button(page, 'Create organization').click();
      await expect(heading(page, 'Sign in')).toBeVisible();
    });
    expect(changes(requests)).toEqual([]);
  });
});

test.describe('the settings', () => {
  test('changes the name and clears the description', async ({ page }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({
      member: account,
      name: 'Acme',
      description: 'Makes everything.',
    });
    await openAs(page, account, `/organizations/${id}`);
    await link(page, 'Settings').click();
    await expect(page).toHaveURL(`${webOrigin()}/organizations/${id}/settings`);
    await expect(page).toHaveTitle('Organization settings · Workaholyx');
    await expect(heading(page, 'Acme')).toBeFocused();
    await expect(link(page, 'Settings')).toHaveAttribute('aria-current', 'page');
    await expect(link(page, 'Overview')).not.toHaveAttribute('aria-current');

    await name(page).fill('  Acme Studio ');
    await button(page, 'Save changes').click();
    await expect(main(page).getByRole('status')).toHaveText('Your changes are saved.');
    await expect(heading(page, 'Acme Studio')).toBeVisible();
    // As it is stored, without the spaces.
    await expect(name(page)).toHaveValue('Acme Studio');

    await description(page).fill('  ');
    await button(page, 'Save changes').click();
    await expect(main(page).getByRole('status')).toHaveText('Your changes are saved.');
    await expect(description(page)).toHaveValue('');
    await link(page, 'Overview').click();
    await expect(main(page).getByText('No description.')).toBeVisible();
  });

  test('sends nothing when nothing is changed, and says so', async ({ page }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: 'Acme', description: 'A\nB' });
    await openAs(page, account, `/organizations/${id}/settings`);
    const requests = await received(async () => {
      await button(page, 'Save changes').click();
      await expect(main(page).getByRole('status')).toHaveText('There are no changes to save.');
    });
    expect(changes(requests)).toEqual([]);
  });

  test('keeps the change of another owner to the other field', async ({ page }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: 'Acme', description: 'Old' });
    await openAs(page, account, `/organizations/${id}/settings`);
    await name(page).fill('Acme Studio');
    await setDescription(id, 'Written by another owner');
    await button(page, 'Save changes').click();
    await expect(main(page).getByRole('status')).toHaveText('Your changes are saved.');
    await expect(description(page)).toHaveValue('Written by another owner');
    await link(page, 'Overview').click();
    await expect(main(page).getByText('Written by another owner')).toBeVisible();
  });

  test('shows and keeps what another owner wrote into a field the person did not change', async ({
    page,
  }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: 'Acme', description: 'Old' });
    await openAs(page, account, `/organizations/${id}/settings`);
    // Typed, and put back: not a change.
    await description(page).fill('Something');
    await description(page).fill('Old');
    await name(page).fill('Acme Studio');
    await setDescription(id, 'Written by another owner');
    await comeBack(page);
    await expect(description(page)).toHaveValue('Written by another owner');
    await expect(name(page)).toHaveValue('Acme Studio');
    await expect(name(page)).toBeFocused();
    await button(page, 'Save changes').click();
    await expect(main(page).getByRole('status')).toHaveText('Your changes are saved.');
    await comeBackAndRead(page, `${LIST}/${id}`);
    await expect(heading(page, 'Acme Studio')).toBeVisible();
    await expect(description(page)).toHaveValue('Written by another owner');
  });

  test('sends nothing for a field that was put back after another owner had changed it', async ({
    page,
  }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: 'Acme', description: 'Old' });
    await openAs(page, account, `/organizations/${id}/settings`);
    await description(page).fill('Something');
    await setDescription(id, 'Written by another owner');
    await setName(id, 'New name');
    await comeBack(page);
    await expect(name(page)).toHaveValue('New name');
    await expect(description(page)).toHaveValue('Something');
    await description(page).fill('Old');
    const requests = await received(async () => {
      await button(page, 'Save changes').click();
      await expect(main(page).getByRole('status')).toHaveText('There are no changes to save.');
      await expect(description(page)).toHaveValue('Written by another owner');
    });
    expect(changes(requests)).toEqual([]);
  });

  test('keeps what is typed while a save is under way, and sends it with the next one', async ({
    page,
  }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: 'Acme' });
    await openAs(page, account, `/organizations/${id}/settings`);
    const answer = await holdAnswer(page, `${LIST}/${id}`, 'PATCH');
    await name(page).fill(' Acme Studio ');
    await button(page, 'Save changes').click();
    await answer.arrived;
    await description(page).fill('Typed meanwhile');
    await answer.release();
    await expect(main(page).getByRole('status')).toHaveText('Your changes are saved.');
    await expect(name(page)).toHaveValue('Acme Studio');
    await expect(description(page)).toHaveValue('Typed meanwhile');
    await expect(description(page)).toBeFocused();
    await button(page, 'Save changes').click();
    await expect(main(page).getByRole('status')).toHaveText('Your changes are saved.');
    await link(page, 'Overview').click();
    await expect(main(page).getByText('Typed meanwhile')).toBeVisible();
  });

  test('takes back what it said about the last save when a field is refused', async ({ page }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: 'Acme' });
    await openAs(page, account, `/organizations/${id}/settings`);
    for (const [value, said] of [
      ['Acme Studio', 'Your changes are saved.'],
      ['Acme Studio', 'There are no changes to save.'],
    ] as const) {
      await name(page).fill(value);
      await button(page, 'Save changes').click();
      await expect(main(page).getByRole('status')).toHaveText(said);
      await name(page).fill('');
      await button(page, 'Save changes').click();
      await expect(name(page)).toHaveAttribute('aria-invalid', 'true');
      await expect(main(page).getByRole('status')).toHaveCount(0);
    }
  });

  test('sends nothing for a description with the line breaks of another system', async ({
    page,
  }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: 'Acme', description: 'A\r\nB' });
    await openAs(page, account, `/organizations/${id}/settings`);
    const requests = await received(async () => {
      await button(page, 'Save changes').click();
      await expect(main(page).getByRole('status')).toHaveText('There are no changes to save.');
    });
    expect(changes(requests)).toEqual([]);
  });

  test('sends nothing for spaces the API would take off', async ({ page }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: 'Acme' });
    await openAs(page, account, `/organizations/${id}/settings`);
    await name(page).fill('  Acme ');
    const requests = await received(async () => {
      await button(page, 'Save changes').click();
      await expect(main(page).getByRole('status')).toHaveText('There are no changes to save.');
    });
    expect(changes(requests)).toEqual([]);
    await expect(name(page)).toHaveValue('Acme');
  });

  // The API refuses such a name, so it is written to the database. A field nobody has changed is
  // not checked, or it would stop the save of another one.
  test('checks only the fields the person has changed', async ({ page }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: '\t' });
    await openAs(page, account, `/organizations/${id}/settings`);
    await description(page).fill('Makes everything.');
    await button(page, 'Save changes').click();
    await expect(main(page).getByRole('status')).toHaveText('Your changes are saved.');
  });

  test('sends nothing for a name with a line break', async ({ page }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: 'Ac\r\nme' });
    await openAs(page, account, `/organizations/${id}/settings`);
    await expect(name(page)).toHaveValue('Acme');
    const requests = await received(async () => {
      await button(page, 'Save changes').click();
      await expect(main(page).getByRole('status')).toHaveText('There are no changes to save.');
    });
    expect(changes(requests)).toEqual([]);
    // Untouched, so it follows what another owner writes.
    await setName(id, 'New\nname');
    await comeBack(page);
    await expect(name(page)).toHaveValue('Newname');
  });

  test('shows a Member text and no form', async ({ page }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({
      member: account,
      name: 'Acme',
      description: 'Makes everything.',
      role: 'MEMBER',
    });
    await openAs(page, account, `/organizations/${id}/settings`);
    await expect(main(page).getByRole('definition')).toHaveText(['Acme', 'Makes everything.']);
    await expect(main(page).getByRole('textbox')).toHaveCount(0);
    await expect(main(page).getByRole('button')).toHaveText(['Leave organization']);
  });

  test('says that the changes may be saved after no answer', async ({ page }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: 'Acme' });
    await openAs(page, account, `/organizations/${id}/settings`);
    await page.route(`${LIST}/${id}`, async (route) => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      await route.fetch();
      await route.abort();
    });
    await name(page).fill('Acme Studio');
    await button(page, 'Save changes').click();
    await expect(main(page).getByRole('alert')).toHaveText(/Save them again to make sure/);
    // Read again: it was saved.
    await expect(heading(page, 'Acme Studio')).toBeVisible();
    // So the field is not a change of this person any more.
    await setName(id, 'New name');
    await comeBack(page);
    await expect(name(page)).toHaveValue('New name');
  });
});

test.describe('an address that must not open', () => {
  const UNKNOWN = '0190c1de-0000-7000-8000-000000000000';

  test('shows a suspended organization without a link, and says so at its address', async ({
    page,
  }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: 'Acme', role: 'MEMBER' });
    await setAccess(id, account, 'DEACTIVATED');
    await openAs(page, account, '/');
    await expect(rows(page)).toHaveText(['AcmeMemberDeactivated']);
    await expect(rows(page).getByRole('link')).toHaveCount(0);
    for (const path of ['', '/members', '/settings'].map(
      (section) => `/organizations/${id}${section}`,
    )) {
      await open(page, path);
      await expect(heading(page, 'Access suspended')).toBeFocused();
      await expect(main(page)).toContainText('An owner of the organization can restore it.');
      await expect(main(page)).not.toContainText('Acme');
    }
    await expectAccessible(page);
    await link(page, 'Go to the start page').click();
    await expect(heading(page, 'Welcome')).toBeVisible();
  });

  // Written here: a person without a verified address never gets this far.
  test('takes only FORBIDDEN for a suspended access', async ({ page }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: 'Acme' });
    await page.route(`${LIST}/${id}`, (route) => refuse(route, 403, 'EMAIL_NOT_VERIFIED'));
    await openAs(page, account, `/organizations/${id}`);
    await expect(main(page).getByRole('alert')).toHaveText('Verify your email address first.');
    await expect(heading(page, 'Access suspended')).toHaveCount(0);
  });

  test('looks the same for an unknown, a malformed and a foreign ID', async ({ page }) => {
    const [account, stranger] = [await verifiedAccount(), await verifiedAccount()];
    const foreign = await insertedOrganization({ member: stranger, name: 'Secret' });
    await sessionOf(page.context(), account);
    for (const section of ['', '/members', '/settings']) {
      const seen: unknown[] = [];
      for (const id of [UNKNOWN, foreign, 'no-such-id', '..%2Fme']) {
        const response = await page.goto(`${webOrigin()}/organizations/${id}${section}`);
        await expect(heading(page, 'Page not found')).toBeVisible();
        seen.push({
          status: response?.status(),
          title: await page.title(),
          main: await main(page).innerHTML(),
        });
      }
      expect(seen).toEqual(seen.map(() => seen[0]));
      expect(JSON.stringify(seen)).not.toContain('Secret');
    }
  });

  test('asks the API nothing about a malformed ID', async ({ page }) => {
    await sessionOf(page.context(), await verifiedAccount());
    const requests = await received(async () => {
      await open(page, '/organizations/..%2Fme');
      await expect(heading(page, 'Page not found')).toBeFocused();
    });
    expect(requests.filter((request) => request !== 'GET /me')).toEqual([]);
  });

  test('leaves no address behind after a sign-out, here and in another tab', async ({
    page,
    context,
  }) => {
    const [account, stranger] = [await verifiedAccount(), await verifiedAccount()];
    const foreign = await insertedOrganization({ member: stranger, name: 'Secret' });
    const suspended = await insertedOrganization({ member: account, name: 'Acme', role: 'MEMBER' });
    await setAccess(suspended, account, 'DEACTIVATED');
    const other = await context.newPage();
    for (const id of [UNKNOWN, 'no-such-id', foreign, suspended]) {
      await openAs(page, account, `/organizations/${id}`);
      await open(other, `/organizations/${id}`);
      for (const tab of [page, other]) {
        await expect(
          heading(tab, id === suspended ? 'Access suspended' : 'Page not found'),
        ).toBeVisible();
      }
      await signOut(page);
      for (const tab of [page, other]) {
        await expect(heading(tab, 'Sign in'), id).toBeVisible();
        await expect(tab, id).toHaveURL(`${webOrigin()}/sign-in`);
      }
    }
  });

  test('comes back to the address after a session that ended by itself', async ({ page }) => {
    const [account, stranger] = [await verifiedAccount(), await verifiedAccount()];
    const foreign = await insertedOrganization({ member: stranger, name: 'Secret' });
    for (const id of [UNKNOWN, foreign, 'no-such-id']) {
      await page.context().clearCookies();
      await open(page, `/organizations/${id}`);
      await expect(page).toHaveURL(`${webOrigin()}/sign-in?next=%2Forganizations%2F${id}`);
      await page.getByLabel('Email', { exact: true }).fill(account.email);
      await page.getByLabel('Password', { exact: true }).fill(account.password);
      await button(page, 'Sign in').click();
      await expect(heading(page, 'Page not found')).toBeVisible();
      await expect(page).toHaveURL(`${webOrigin()}/organizations/${id}`);
    }
  });
});

for (const scheme of ['dark', 'light'] as const) {
  test(`is accessible, by keyboard and on a phone: ${scheme}`, async ({ page }) => {
    const account = await verifiedAccount();
    await page.emulateMedia({ colorScheme: scheme });
    const wide = { width: 1280, height: 800 };
    const phone = { width: 390, height: 844 };
    const check = async () => {
      for (const size of [phone, wide]) {
        await page.setViewportSize(size);
        await expectAccessible(page);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(size.width);
      }
      await page.setViewportSize(phone);
    };

    await openAs(page, account, '/');
    await expect(link(page, 'New organization')).toBeVisible();
    await check();
    await expectFingerSize(link(page, 'New organization'));
    await page.keyboard.press('Tab');
    await expect(link(page, 'New organization')).toBeFocused();
    await page.keyboard.press('Enter');

    await expect(heading(page, 'New organization')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(name(page)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(name(page)).toHaveAttribute('aria-invalid', 'true');
    await check();
    for (const target of [
      main(page).getByRole('link', { name: 'Organizations' }),
      name(page),
      description(page),
      button(page, 'Create organization'),
    ]) {
      await expectFingerSize(target);
    }
    // The longest name, without a place to break.
    const longest = 'W'.repeat(100);
    await page.keyboard.type(longest);
    await page.keyboard.press('Tab');
    await page.keyboard.type('Makes everything.');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Space');

    await expect(heading(page, longest)).toBeFocused();
    await check();
    for (const section of ['Overview', 'Members', 'Invitations', 'Settings'])
      await expectFingerSize(link(page, section));
    await page.keyboard.press('Tab');
    await expect(link(page, 'Overview')).toBeFocused();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(button(page, 'Save changes')).toBeVisible();
    await expect(heading(page, longest)).toBeFocused();
    await check();
    await expectFingerSize(button(page, 'Save changes'));

    await insertedOrganization({ member: account, name: 'Second', role: 'MEMBER' });
    const suspended = await insertedOrganization({
      member: account,
      name: 'Third',
      role: 'MEMBER',
    });
    await setAccess(suspended, account, 'DEACTIVATED');
    await main(page).getByRole('link', { name: 'Organizations' }).click();
    await expect(rows(page)).toHaveCount(3);
    await check();
    // The whole row is the target of its link.
    await expectFingerSize(rows(page).nth(1));
    const box = await rows(page).nth(1).boundingBox();
    await page.mouse.click((box?.x ?? 0) + (box?.width ?? 0) - 8, (box?.y ?? 0) + 8);
    await expect(heading(page, 'Second')).toBeFocused();
  });
}
