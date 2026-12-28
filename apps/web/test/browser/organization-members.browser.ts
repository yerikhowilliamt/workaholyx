// The members of an organization, and leaving it. Nothing is stood in for, except where a test
// says so.
import { expect, type Page, test } from '@playwright/test';
import { expectAccessible } from './accessible';
import { accountMenu } from './account-menu';
import { clientAddress, verifiedAccount } from './accounts';
import { expectFingerSize } from './finger-size';
import { sessionOf } from './google-stand-in';
import {
  button,
  changes,
  heading,
  holdAnswer,
  insertedOrganization,
  insertedWorkspace,
  link,
  LIST,
  main,
  openAs,
  received,
} from './organizations';
import { webOrigin } from './stack';

test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': clientAddress() });
});

const rows = (page: Page) =>
  page.getByRole('list', { name: 'Organizations' }).getByRole('listitem');
const dialog = (page: Page) => page.getByRole('dialog');
const inDialog = (page: Page, name: string) =>
  dialog(page).getByRole('button', { name, exact: true });

test.describe('leaving', () => {
  test('asks before leaving, and sends nothing after Cancel', async ({ page }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: 'Acme', role: 'MEMBER' });
    await openAs(page, account, `/organizations/${id}/settings`);
    const requests = await received(async () => {
      for (const close of ['Cancel', 'Close', 'Escape']) {
        await button(page, 'Leave organization').click();
        await expect(dialog(page)).toHaveAccessibleName('Leave Acme?');
        await expect(dialog(page)).toHaveAccessibleDescription(
          /^You lose access to this organization, and your membership in every workspace of it ends\. .* you need a new invitation\.$/,
        );
        // The first control is the one that changes nothing.
        await expect(inDialog(page, 'Cancel')).toBeFocused();
        if (close === 'Escape') await page.keyboard.press('Escape');
        else await inDialog(page, close).click();
        await expect(dialog(page)).toHaveCount(0);
        await expect(button(page, 'Leave organization'), close).toBeFocused();
      }
    });
    expect(changes(requests)).toEqual([]);
  });

  test('leaves the organization and shows it nowhere', async ({ page }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: 'Acme', role: 'MEMBER' });
    await insertedOrganization({ member: account, name: 'Other' });
    const url = `${LIST}/${id}`;
    // The way to the home page is held, so that what shows on the way out has its time.
    const onTheWay = Promise.withResolvers<undefined>();
    await page.route(
      ({ pathname, searchParams }) => pathname === '/' && searchParams.has('_rsc'),
      async (route) => {
        await onTheWay.promise;
        await route.continue();
      },
    );
    await openAs(page, account, '/');
    await expect(rows(page)).toHaveText(['AcmeMember', 'OtherOwner']);
    await link(page, 'Acme').click();
    await expect(heading(page, 'Acme')).toBeFocused();
    await link(page, 'Settings').click();
    await page.evaluate(() => {
      new MutationObserver(() => {
        if (document.body.textContent.includes('Page not found')) {
          Object.assign(window, { sawNotFound: true });
        }
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    const list = await holdAnswer(page, LIST, 'GET');
    await button(page, 'Leave organization').click();
    const answered = page.waitForResponse(`${url}/leave`);
    await inDialog(page, 'Leave organization').click();
    expect((await answered).status()).toBe(204);
    // Later than any read that followed the change.
    for (let round = 0; round < 2; round += 1) {
      const status = await page.evaluate(
        async (path) => (await fetch(path)).status,
        `/api/organizations/${id}`,
      );
      expect(status).toBe(404);
    }
    onTheWay.resolve(undefined);
    await expect(page).toHaveURL(`${webOrigin()}/`);
    await expect(heading(page, 'Welcome')).toBeFocused();
    // The list from before would show it until the answer comes.
    await list.arrived;
    await expect(main(page)).not.toContainText('Acme');
    await list.release();
    await expect(rows(page)).toHaveText(['OtherOwner']);
    expect(await page.evaluate(() => 'sawNotFound' in window)).toBe(false);

    // The same document, so whatever the cache still holds would show at once.
    const again = await holdAnswer(page, url, 'GET');
    await page.goBack();
    await again.arrived;
    await expect(main(page).getByRole('status', { name: 'Loading' })).toBeVisible();
    await expect(main(page)).not.toContainText('Acme');
    await again.release();
    await expect(heading(page, 'Page not found')).toBeVisible();
  });

  for (const scope of ['organization', 'workspace'] as const) {
    test(`says in the dialog why the last owner of the ${scope} cannot leave`, async ({ page }) => {
      const account = await verifiedAccount();
      const id = await insertedOrganization({
        member: account,
        name: 'Acme',
        role: scope === 'organization' ? 'OWNER' : 'MEMBER',
      });
      if (scope === 'workspace') await insertedWorkspace(id, account);
      await openAs(page, account, `/organizations/${id}/settings`);
      await expect(button(page, 'Leave organization')).toBeVisible();
      const before = await main(page).innerHTML();
      await button(page, 'Leave organization').click();
      await inDialog(page, 'Leave organization').click();
      await expect(dialog(page).getByRole('alert')).toHaveText(
        'You are the last active owner of this organization or of one of its workspaces. It needs another active owner first.',
      );
      await expect(dialog(page).locator('[tabindex="-1"]:has([role="alert"])')).toBeFocused();
      await expectAccessible(page);
      await inDialog(page, 'Cancel').click();
      await expect(dialog(page)).toHaveCount(0);
      expect(await main(page).innerHTML()).toBe(before);
    });
  }

  test('sends one request, and stays open until it is answered', async ({ page }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: 'Acme', role: 'MEMBER' });
    await openAs(page, account, `/organizations/${id}/settings`);
    const answer = await holdAnswer(page, `${LIST}/${id}/leave`, 'POST');
    const requests = await received(async () => {
      await button(page, 'Leave organization').click();
      await inDialog(page, 'Leave organization').dblclick();
      await answer.arrived;
      await expect(inDialog(page, 'Cancel')).toBeDisabled();
      await expect(inDialog(page, 'Close')).toBeDisabled();
      await page.keyboard.press('Escape');
      await page.mouse.click(4, 4);
      await expect(dialog(page)).toHaveAttribute('data-state', 'open');
      await answer.release();
      await expect(heading(page, 'Welcome')).toBeFocused();
    });
    expect(changes(requests)).toEqual([`POST /organizations/${id}/leave`]);
  });

  test('sends no leave for somebody else', async ({ page, context }) => {
    const [a, b] = [await verifiedAccount('Person A'), await verifiedAccount('Person B')];
    const id = await insertedOrganization({ member: a, name: 'Acme', role: 'MEMBER' });
    await openAs(page, a, `/organizations/${id}/settings`);
    await button(page, 'Leave organization').click();
    await sessionOf(context, b);
    const requests = await received(async () => {
      await inDialog(page, 'Leave organization').click();
      await expect(accountMenu(page)).toHaveAccessibleName('Account menu, PB');
      await expect(heading(page, 'Page not found')).toBeVisible();
      await expect(dialog(page)).toHaveCount(0);
    });
    expect(changes(requests)).toEqual([]);
  });

  // The API does it; that its answer is lost is written here.
  test('says that the result is not known, and then what is true', async ({ page }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: 'Acme', role: 'MEMBER' });
    const url = `${LIST}/${id}`;
    await openAs(page, account, `/organizations/${id}/settings`);
    await page.route(`${url}/leave`, async (route) => {
      await route.fetch();
      await route.abort();
    });
    const read = await holdAnswer(page, url, 'GET');
    const requests = await received(async () => {
      await button(page, 'Leave organization').click();
      await inDialog(page, 'Leave organization').click();
      await expect(dialog(page).getByRole('alert')).toHaveText(
        'We could not find out whether you left the organization.',
      );
      await read.release();
      await expect(heading(page, 'Page not found')).toBeFocused();
      await expect(dialog(page)).toHaveCount(0);
    });
    expect(changes(requests)).toHaveLength(1);
  });

  test('is accessible, by keyboard and on a phone', async ({ page }) => {
    const account = await verifiedAccount();
    // The longest name, without a place to break.
    const longest = 'W'.repeat(100);
    const id = await insertedOrganization({ member: account, name: longest, role: 'MEMBER' });
    for (const colorScheme of ['dark', 'light'] as const) {
      await page.emulateMedia({ colorScheme });
      await openAs(page, account, `/organizations/${id}/settings`);
      for (const [width, height] of [
        [390, 844],
        [1280, 800],
      ] as const) {
        await page.setViewportSize({ width, height });
        if (width === 390) await expectFingerSize(button(page, 'Leave organization'));
        await expectAccessible(page);
        await button(page, 'Leave organization').focus();
        await page.keyboard.press('Enter');
        await expect(inDialog(page, 'Cancel')).toBeFocused();
        await expectAccessible(page);
        if (width === 390) {
          for (const name of ['Cancel', 'Leave organization', 'Close']) {
            await expectFingerSize(inDialog(page, name));
          }
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        await page.keyboard.press('Enter');
        await expect(dialog(page)).toHaveCount(0);
      }
    }
  });
});
