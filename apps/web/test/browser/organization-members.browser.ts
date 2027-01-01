// The members of an organization, and leaving it. Nothing is stood in for, except where a test
// says so.
import { randomBytes } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { expectAccessible, settled } from './accessible';
import { accountMenu } from './account-menu';
import { clientAddress, verifiedAccount } from './accounts';
import { expectFingerSize } from './finger-size';
import { sessionOf } from './google-stand-in';
import {
  button,
  changes,
  comeBackAndRead,
  heading,
  holdAnswer,
  insertedOrganization,
  insertMembers,
  insertedWorkspace,
  link,
  LIST,
  main,
  open,
  openAs,
  received,
  refuse,
  setAccess,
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

/** Holds the way to the home page until the promise it returns is resolved. */
async function holdHomePage(page: Page): Promise<PromiseWithResolvers<undefined>> {
  const onTheWay = Promise.withResolvers<undefined>();
  await page.route(
    ({ pathname, searchParams }) => pathname === '/' && searchParams.has('_rsc'),
    async (route) => {
      await onTheWay.promise;
      await route.continue();
    },
  );
  return onTheWay;
}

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
        await expect(inDialog(page, 'Leave organization')).toHaveClass(/state-danger/);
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
    // What shows on the way out has its time.
    const onTheWay = await holdHomePage(page);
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

  test('closes the page the person went back to before the answer', async ({ page }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: 'Acme', role: 'MEMBER' });
    await openAs(page, account, `/organizations/${id}`);
    await link(page, 'Settings').click();
    const answer = await holdAnswer(page, `${LIST}/${id}/leave`, 'POST');
    await button(page, 'Leave organization').click();
    await inDialog(page, 'Leave organization').click();
    await answer.arrived;
    await page.goBack();
    await expect(page).toHaveURL(`${webOrigin()}/organizations/${id}`);
    await expect(dialog(page)).toHaveCount(0);
    await expect(heading(page, 'Acme')).toBeVisible();
    await answer.release();
    await expect(heading(page, 'Page not found')).toBeFocused();
    await expect(main(page)).not.toContainText('Acme');
  });

  test('sends one leave when Enter comes again after the answer', async ({ page }) => {
    const account = await verifiedAccount();
    const id = await insertedOrganization({ member: account, name: 'Acme', role: 'MEMBER' });
    const onTheWay = await holdHomePage(page);
    await openAs(page, account, `/organizations/${id}/settings`);
    const requests = await received(async () => {
      await button(page, 'Leave organization').click();
      await inDialog(page, 'Leave organization').focus();
      const answer = page.waitForResponse(`${LIST}/${id}/leave`);
      await page.keyboard.press('Enter');
      await (await answer).finished();
      await expect(dialog(page).and(page.locator('[data-state="closed"]'))).toBeVisible();
      await page.keyboard.press('Enter');
      await expect(dialog(page)).toHaveCount(0);
      onTheWay.resolve(undefined);
      await expect(heading(page, 'Welcome')).toBeFocused();
    });
    expect(changes(requests)).toEqual([`POST /organizations/${id}/leave`]);
  });

  test('says "Page not found" in another section opened on the way out', async ({ page }) => {
    const account = await verifiedAccount();
    await insertedOrganization({ member: account, name: 'Acme', role: 'MEMBER' });
    // Opened twice, so that the page knows an answer from an earlier visit.
    await openAs(page, account, '/');
    await link(page, 'Acme').click();
    await expect(link(page, 'Settings')).toBeVisible();
    await link(page, 'Organizations').click();
    await link(page, 'Acme').click();
    await link(page, 'Settings').click();
    const onTheWay = await holdHomePage(page);
    await button(page, 'Leave organization').click();
    await inDialog(page, 'Leave organization').click();
    await expect(dialog(page)).toHaveCount(0);
    await link(page, 'Overview').click();
    await expect(heading(page, 'Page not found')).toBeVisible();
    await expect(main(page)).not.toContainText('Acme');
    onTheWay.resolve(undefined);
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

test.describe('the members', () => {
  test.use({ timezoneId: 'Asia/Jakarta' });

  /** An organization of a new account with these members, who all joined before its owner. */
  async function acme(members: Parameters<typeof insertMembers>[1]) {
    const owner = await verifiedAccount('Olivia Owner');
    const id = await insertedOrganization({ member: owner, name: 'Acme' });
    return {
      owner,
      id,
      members: await insertMembers(id, members),
      page: `/organizations/${id}/members`,
      url: `${LIST}/${id}/members`,
    };
  }
  const memberRows = (page: Page) =>
    page.getByRole('list', { name: 'Members' }).getByRole('listitem');
  const row = (page: Page, name: string) => memberRows(page).filter({ hasText: name });
  const crowd = Array.from({ length: 50 }, (_, index) => ({ name: `Person ${String(index)}` }));

  test('shows an Owner every current member', async ({ page }) => {
    const joinedAt = new Date('2026-12-27T23:30:00Z');
    const { owner, id, members } = await acme([
      { name: 'Anna', joinedAt },
      { name: 'Ben', role: 'OWNER', joinedAt: new Date(joinedAt.getTime() + 60_000) },
      {
        name: 'Cleo',
        status: 'DEACTIVATED',
        joinedAt: new Date(joinedAt.getTime() + 120_000),
      },
    ]);
    await openAs(page, owner, `/organizations/${id}`);
    await link(page, 'Members').click();
    await expect(heading(page, 'Acme')).toBeFocused();
    const [anna, ben, cleo] = members.map(({ email }) => email);
    await expect(memberRows(page)).toHaveText([
      `Anna${anna ?? ''}Member · Active · Joined 28 Dec 2026, 06:30DeactivateRemove`,
      `Ben${ben ?? ''}Owner · Active · Joined 28 Dec 2026, 06:31DeactivateRemove`,
      `Cleo${cleo ?? ''}Member · Joined 28 Dec 2026, 06:32DeactivatedReactivateRemove`,
      // The API refuses a command on oneself.
      new RegExp(`^Olivia Owner${owner.email}You · Owner · Active · Joined [^A-Z]+[A-Z][^A-Z]+$`),
    ]);
    await expect(
      main(page).getByText('A member becomes an owner by accepting an invitation as an owner.'),
    ).toBeVisible();
  });

  test('tells a Member that only owners see the members', async ({ page }) => {
    const member = await verifiedAccount();
    const id = await insertedOrganization({ member, name: 'Acme', role: 'MEMBER' });
    const requests = await received(async () => {
      await openAs(page, member, `/organizations/${id}`);
      await expect(link(page, 'Settings')).toBeVisible();
      await expect(link(page, 'Members')).toHaveCount(0);
      await open(page, `/organizations/${id}/members`);
      await expect(
        main(page).getByText('Only an owner of the organization can see its members.'),
      ).toBeVisible();
    });
    expect(requests).toContain(`GET /organizations/${id}`);
    expect(requests).not.toContain(`GET /organizations/${id}/members`);
  });

  test('asks before it takes away access, and says what follows', async ({ page }) => {
    const { owner, page: path, members } = await acme([{ name: 'Anna' }]);
    const email = members[0]?.email ?? '';
    await openAs(page, owner, path);
    const requests = await received(async () => {
      for (const [action, text] of [
        [
          'Deactivate',
          `Anna (${email}) can no longer open Acme or any of its workspaces until an owner reactivates them. Invitations they have sent that nobody has accepted yet are cancelled for good, also after a reactivation.`,
        ],
        [
          'Remove',
          `Anna (${email}) loses access to Acme, and their membership in every workspace of it ends. Invitations they have sent that nobody has accepted yet are cancelled. To come back, they need a new invitation.`,
        ],
      ] as const) {
        await button(page, `${action} Anna`).click();
        await expect(dialog(page)).toHaveAccessibleName(`${action} Anna?`);
        await expect(dialog(page)).toHaveAccessibleDescription(text);
        await expect(inDialog(page, action)).toHaveClass(/state-danger/);
        await page.keyboard.press('Escape');
        await expect(dialog(page)).toHaveCount(0);
        await expect(button(page, `${action} Anna`)).toBeFocused();
      }
    });
    expect(changes(requests)).toEqual([]);
  });

  // The dialog takes about 0.3 s to go, and its buttons are there until then.
  test('sends nothing from a dialog that was closed', async ({ page }) => {
    const { owner, page: path } = await acme([{ name: 'Anna' }]);
    await openAs(page, owner, path);
    const requests = await received(async () => {
      for (const wait of [0, 100, 250]) {
        await button(page, 'Remove Anna').click();
        await inDialog(page, 'Remove').focus();
        await page.keyboard.press('Escape');
        await page.waitForTimeout(wait);
        await page.keyboard.press('Enter');
        // On a slow machine the dialog was gone, and Enter has opened it again.
        await page.keyboard.press('Escape');
        await expect(dialog(page)).toHaveCount(0);
        await expect(row(page, 'Anna')).toBeVisible();
      }
    });
    expect(changes(requests)).toEqual([]);
  });

  test('sends one request when the second click comes after the answer', async ({ page }) => {
    const { owner, id, page: path, url } = await acme([{ name: 'Anna' }, { name: 'Ben' }]);
    await openAs(page, owner, path);
    const requests = await received(async () => {
      await button(page, 'Remove Anna').click();
      await settled(page);
      const box = await inDialog(page, 'Remove').boundingBox();
      const [x, y] = [(box?.x ?? 0) + 8, (box?.y ?? 0) + 8];
      const answer = page.waitForResponse(`${url}/*/remove`);
      await page.mouse.click(x, y);
      await (await answer).finished();
      await expect(dialog(page).and(page.locator('[data-state="closed"]'))).toBeVisible();
      await page.mouse.click(x, y);
      await expect(dialog(page)).toHaveCount(0);
      await expect(memberRows(page)).toHaveCount(2);
    });
    expect(changes(requests)).toHaveLength(1);
    expect(changes(requests)[0]).toMatch(
      new RegExp(`^POST /organizations/${id}/members/.*/remove$`),
    );
  });

  test('shows the new state from the answer', async ({ page }) => {
    const { owner, page: path, url } = await acme([{ name: 'Anna' }, { name: 'Ben' }]);
    await openAs(page, owner, path);
    await expect(memberRows(page)).toHaveCount(3);
    // No read says it from here on.
    await page.route(url, (route) => refuse(route, 429, 'RATE_LIMITED'));
    const requests = await received(async () => {
      await button(page, 'Deactivate Anna').click();
      await inDialog(page, 'Deactivate').click();
      await expect(dialog(page)).toHaveCount(0);
      await expect(row(page, 'Anna')).toContainText('Deactivated');
      // The button says something else now, so a second Enter must not press it.
      await expect(row(page, 'Anna')).toBeFocused();
      await page.keyboard.press('Enter');
      await page.keyboard.press('Enter');

      await button(page, 'Reactivate Anna').click();
      await expect(row(page, 'Anna')).toContainText('Active');
      await expect(row(page, 'Anna')).toBeFocused();

      await button(page, 'Remove Anna').click();
      await inDialog(page, 'Remove').click();
      await expect(memberRows(page)).toHaveCount(2);
      await expect(row(page, 'Anna')).toHaveCount(0);
    });
    expect(changes(requests).map((request) => request.split('/').at(-1))).toEqual([
      'deactivate',
      'reactivate',
      'remove',
    ]);
    await page.unroute(url);
    await button(page, 'Try again').click();
    await expect(main(page).getByRole('alert')).toHaveCount(0);
    await expect(memberRows(page)).toHaveCount(2);
  });

  for (const how of ['after Cancel', 'after a read that failed', 'on coming back'] as const) {
    test(`gives the focus to the row when a button says something else: ${how}`, async ({
      page,
    }) => {
      const { owner, id, page: path, url, members } = await acme([{ name: 'Anna' }]);
      await openAs(page, owner, path);
      await expect(memberRows(page)).toHaveCount(2);
      // Somebody else deactivates Anna while the focus is on the button that would do it.
      const [anna] = members;
      if (anna === undefined) throw new Error('No member.');
      const requests = await received(async () => {
        if (how === 'on coming back') {
          await button(page, 'Deactivate Anna').focus();
          await setAccess(id, anna, 'DEACTIVATED');
          await comeBackAndRead(page, url);
        } else {
          await button(page, 'Deactivate Anna').click();
          await setAccess(id, anna, 'DEACTIVATED');
          if (how === 'after a read that failed') {
            await page.route(url, (route) => refuse(route, 429, 'RATE_LIMITED'));
          }
          const read = how === 'after Cancel' ? await holdAnswer(page, url, 'GET') : undefined;
          await inDialog(page, 'Deactivate').click();
          await expect(dialog(page).getByRole('alert')).toHaveText('Anna is already deactivated.');
          await inDialog(page, 'Cancel').click();
          await expect(button(page, 'Deactivate Anna')).toBeFocused();
          if (read !== undefined) await read.release();
          else {
            await page.unroute(url);
            await comeBackAndRead(page, url);
          }
        }
        await expect(button(page, 'Reactivate Anna')).toBeVisible();
        await expect(row(page, 'Anna')).toBeFocused();
        await page.keyboard.press('Enter');
        // Time for a request Enter had started to show; the focus above is what proves it cannot.
        await comeBackAndRead(page, url);
      });
      expect(changes(requests).filter((request) => request.endsWith('/reactivate'))).toEqual([]);
    });
  }

  test('cuts no title in a window of a usual size', async ({ page }) => {
    const name = 'W'.repeat(100);
    const { owner, page: path } = await acme([{ name }]);
    await openAs(page, owner, path);
    await button(page, `Deactivate ${name}`).click();
    const title = dialog(page).getByRole('heading');
    // A desktop, a phone and a phone on its side.
    for (const size of [
      { width: 1280, height: 800 },
      { width: 390, height: 844 },
      { width: 844, height: 390 },
    ]) {
      await page.setViewportSize(size);
      await settled(page);
      expect(
        await title.evaluate((element) => element.scrollHeight - element.clientHeight),
      ).toBeLessThanOrEqual(0);
    }
  });

  test('breaks a long address inside the dialog on a phone', async ({ page }) => {
    // Without a place to break, and new each time: an address is taken once.
    const email = `${'w'.repeat(48)}${randomBytes(6).toString('hex')}@workaholyx.invalid`;
    const { owner, page: path } = await acme([{ name: 'Anna', email }]);
    await page.setViewportSize({ width: 390, height: 844 });
    await openAs(page, owner, path);
    await button(page, 'Deactivate Anna').click();
    await expect(dialog(page)).toContainText(email);
    await settled(page);
    // What scrolls in the dialog does not scroll to the side.
    const beyond = await dialog(page)
      .getByText(email)
      .evaluate((text) => text.scrollWidth - text.clientWidth);
    expect(beyond).toBeLessThanOrEqual(0);
  });

  test('does not scroll to the row that takes the focus', async ({ page }) => {
    const many = Array.from({ length: 30 }, (_, index) => ({ name: `Person ${String(index)}` }));
    const {
      owner,
      page: path,
      url,
    } = await acme([{ name: 'Anna', status: 'DEACTIVATED' }, ...many]);
    await openAs(page, owner, path);
    await expect(memberRows(page)).toHaveCount(32);
    const answer = await holdAnswer(page, `${url}/*/reactivate`, 'POST');
    await button(page, 'Reactivate Anna').click();
    await answer.arrived;
    await page.evaluate(() => {
      window.scrollTo(0, document.body.scrollHeight);
    });
    const before = await page.evaluate(() => window.scrollY);
    await answer.release();
    await expect(row(page, 'Anna')).toBeFocused();
    // The row above got lower by its chip at most.
    expect(before - (await page.evaluate(() => window.scrollY))).toBeLessThan(100);
  });

  test('runs one command of a row at a time, also from a new button', async ({ page }) => {
    const {
      owner,
      id,
      page: path,
      url,
      members,
    } = await acme([{ name: 'Ben', status: 'DEACTIVATED' }, { name: 'Cara' }]);
    await openAs(page, owner, path);
    await expect(memberRows(page)).toHaveCount(3);
    // Held before the API sees it, while another owner reactivates Ben.
    const held = Promise.withResolvers<undefined>();
    await page.route(`${url}/*/reactivate`, async (route) => {
      await held.promise;
      await route.continue();
    });
    await button(page, 'Reactivate Ben').click();
    const [ben] = members;
    if (ben === undefined) throw new Error('No member.');
    await setAccess(id, ben, 'ACTIVE');
    await comeBackAndRead(page, url);
    for (const action of ['Deactivate Ben', 'Remove Ben']) {
      await expect(button(page, action)).toHaveAttribute('aria-busy', 'true');
      // It stays clickable for a script, and does nothing.
      await button(page, action).click({ force: true });
      await expect(dialog(page)).toHaveCount(0);
    }
    // Another row is not held up.
    await button(page, 'Deactivate Cara').click();
    await inDialog(page, 'Cancel').click();
    held.resolve(undefined);
    await expect(main(page).getByText('Ben is already active.')).toBeVisible();
    await button(page, 'Deactivate Ben').click();
    await expect(dialog(page)).toHaveAccessibleName('Deactivate Ben?');
  });

  test('leaves the focus on another row when a row command is refused', async ({ page }) => {
    const {
      owner,
      id,
      page: path,
      url,
      members,
    } = await acme([{ name: 'Ben', status: 'DEACTIVATED' }, { name: 'Cara' }]);
    await openAs(page, owner, path);
    await expect(memberRows(page)).toHaveCount(3);
    if (members[0] !== undefined) await setAccess(id, members[0], 'ACTIVE');
    const answer = await holdAnswer(page, `${url}/*/reactivate`, 'POST');
    await button(page, 'Reactivate Ben').click();
    await answer.arrived;
    await button(page, 'Remove Cara').focus();
    await answer.release();
    await expect(main(page).getByText('Ben is already active.')).toBeVisible();
    await expect(button(page, 'Remove Cara')).toBeFocused();
  });

  test('says why with the focus on the row, where Safari leaves it', async ({ page }) => {
    const {
      owner,
      id,
      page: path,
      url,
      members,
    } = await acme([{ name: 'Ben', status: 'DEACTIVATED' }]);
    await openAs(page, owner, path);
    await expect(memberRows(page)).toHaveCount(2);
    if (members[0] !== undefined) await setAccess(id, members[0], 'ACTIVE');
    const answer = await holdAnswer(page, `${url}/*/reactivate`, 'POST');
    await button(page, 'Reactivate Ben').click();
    await answer.arrived;
    await row(page, 'Ben').focus();
    await answer.release();
    await expect(page.locator('[tabindex="-1"]:has(> [role="alert"])')).toBeFocused();
  });

  for (const [width, height] of [
    [320, 256],
    [320, 200],
    [320, 420],
    [390, 320],
    [1000, 200],
  ] as const) {
    test(`leaves room for the buttons in a window ${String(width)} by ${String(height)}px`, async ({
      page,
    }) => {
      const name = 'W'.repeat(100);
      const { owner, page: path } = await acme([{ name }]);
      await openAs(page, owner, path);
      await expect(memberRows(page)).toHaveCount(2);
      await page.setViewportSize({ width, height });
      await button(page, `Deactivate ${name}`).click();
      await settled(page);
      // Two lines and no more: a third one would show in a padding below them.
      const shown = await dialog(page)
        .getByRole('heading')
        .evaluate((title) => {
          const { lineHeight, paddingTop } = getComputedStyle(title);
          return (title.clientHeight - parseFloat(paddingTop)) / parseFloat(lineHeight);
        });
      expect(shown).toBeLessThan(2.1);
      // With the mouse: the title must leave the button a place inside the window.
      await inDialog(page, 'Deactivate').click();
      await expect(dialog(page)).toHaveCount(0);
      await expect(row(page, name)).toContainText('Deactivated');
    });
  }

  test('keeps the focus in the list after a removal', async ({ page }) => {
    const { owner, id, page: path } = await acme([{ name: 'Anna' }, { name: 'Ben' }]);
    await openAs(page, owner, path);
    for (const [name, focused] of [
      ['Anna', 'Ben'],
      ['Ben', 'Olivia Owner'],
    ] as const) {
      await button(page, `Remove ${name}`).click();
      await inDialog(page, 'Remove').click();
      await expect(row(page, name)).toHaveCount(0);
      await expect(row(page, focused)).toBeFocused();
    }
    // The last row has none below it.
    await insertMembers(id, [{ name: 'Zoe', joinedAt: new Date(Date.now() + 1000) }]);
    await page.reload();
    await button(page, 'Remove Zoe').click();
    await inDialog(page, 'Remove').click();
    await expect(row(page, 'Zoe')).toHaveCount(0);
    await expect(row(page, 'Olivia Owner')).toBeFocused();
  });

  test('says in the dialog why the last owner of a workspace stays', async ({ page }) => {
    const { owner, id, page: path, members } = await acme([{ name: 'Anna' }]);
    if (members[0] !== undefined) await insertedWorkspace(id, members[0]);
    await openAs(page, owner, path);
    await expect(memberRows(page)).toHaveCount(2);
    const before = await row(page, 'Anna').innerHTML();
    for (const action of ['Deactivate', 'Remove']) {
      await button(page, `${action} Anna`).click();
      await inDialog(page, action).click();
      await expect(dialog(page).getByRole('alert')).toHaveText(
        'Anna is the last active owner of a workspace in this organization. That workspace needs another active owner first.',
      );
      await inDialog(page, 'Cancel').click();
      await expect(button(page, `${action} Anna`)).toBeFocused();
      expect(await row(page, 'Anna').innerHTML()).toBe(before);
    }
  });

  for (const [action, meanwhile, text] of [
    ['Deactivate', 'DEACTIVATED', 'Anna is already deactivated.'],
    ['Reactivate', 'ACTIVE', 'Anna is already active.'],
    ...(['Deactivate', 'Reactivate', 'Remove'] as const).map(
      (each) =>
        [
          each,
          'ENDED',
          'Anna could not be found. They may have left or been removed in the meantime.',
        ] as const,
    ),
  ] as const) {
    test(`says that somebody else was faster: ${action}, ${meanwhile}`, async ({ page }) => {
      const asks = action !== 'Reactivate';
      const {
        owner,
        id,
        page: path,
        members,
      } = await acme([{ name: 'Anna', status: asks ? 'ACTIVE' : 'DEACTIVATED' }, { name: 'Ben' }]);
      await openAs(page, owner, path);
      await expect(memberRows(page)).toHaveCount(3);
      if (asks) await button(page, `${action} Anna`).click();
      if (members[0] !== undefined) await setAccess(id, members[0], meanwhile);
      if (asks) await inDialog(page, action).click();
      else await button(page, `${action} Anna`).click();
      const alert = (asks ? dialog(page) : main(page)).getByRole('alert');
      await expect(alert).toHaveText(text);
      await expect(page.locator('[tabindex="-1"]:has(> [role="alert"])')).toBeFocused();
      // The list was read again, and what the dialog says stays.
      if (meanwhile === 'ENDED')
        await expect(page.getByText('Anna', { exact: true })).toHaveCount(0);
      else
        await expect(
          page.getByLabel(meanwhile === 'ACTIVE' ? 'Deactivate Anna' : 'Reactivate Anna'),
        ).toHaveCount(1);
      await expect(alert).toHaveText(text);
      if (!asks) return;
      await inDialog(page, 'Cancel').click();
      await expect(dialog(page)).toHaveCount(0);
      await expect(
        // The button says "Reactivate" now, and does it without asking.
        row(page, meanwhile === 'ENDED' ? 'Ben' : 'Anna'),
      ).toBeFocused();
    });
  }

  // The API does it; that its answer is lost, or a 500, is written here.
  test('says that the result is not known', async ({ page }) => {
    const {
      owner,
      page: path,
      url,
    } = await acme([{ name: 'Anna' }, { name: 'Ben', status: 'DEACTIVATED' }]);
    await openAs(page, owner, path);
    await page.route(`${url}/*/*`, async (route) => {
      await route.fetch();
      if (route.request().url().endsWith('/reactivate')) await refuse(route, 500, 'INTERNAL_ERROR');
      else await route.abort();
    });
    const requests = await received(async () => {
      await button(page, 'Deactivate Anna').click();
      await inDialog(page, 'Deactivate').click();
      await expect(dialog(page).getByRole('alert')).toHaveText(
        'We could not find out whether Anna was deactivated. Check the list before you try again.',
      );
      await inDialog(page, 'Cancel').click();
      await expect(row(page, 'Anna')).toContainText('Deactivated');
      await button(page, 'Reactivate Ben').click();
      await expect(main(page).getByRole('alert')).toHaveText(
        'We could not find out whether Ben was reactivated. Check the list before you try again.',
      );
      await expect(row(page, 'Ben')).toContainText('Active');
    });
    expect(changes(requests)).toHaveLength(2);
  });

  test('leaves the focus where the person has gone since', async ({ page }) => {
    const {
      owner,
      id,
      page: path,
      url,
      members,
    } = await acme([{ name: 'Ben', status: 'DEACTIVATED' }]);
    await openAs(page, owner, path);
    await expect(memberRows(page)).toHaveCount(2);
    // Somebody else was faster, so the answer is a refusal.
    if (members[0] !== undefined) await setAccess(id, members[0], 'ACTIVE');
    const answer = await holdAnswer(page, `${url}/*/reactivate`, 'POST');
    await button(page, 'Reactivate Ben').click();
    await answer.arrived;
    await link(page, 'Overview').focus();
    await answer.release();
    await expect(main(page).getByText('Ben is already active.')).toBeVisible();
    await expect(link(page, 'Overview')).toBeFocused();
  });

  // The refusal is stood in for, as above.
  test('does not pull the focus to a refused list once it is elsewhere', async ({ page }) => {
    const { owner, page: path, url } = await acme([{ name: 'Anna' }]);
    await openAs(page, owner, path);
    await expect(memberRows(page)).toHaveCount(2);
    await link(page, 'Overview').focus();
    await page.route(url, (route) => refuse(route, 403, 'FORBIDDEN'));
    await comeBackAndRead(page, url);
    await expect(main(page).getByRole('alert')).toHaveText('You are not allowed to do this.');
    await expect(memberRows(page)).toHaveCount(0);
    await expect(link(page, 'Overview')).toBeFocused();
  });

  // The API refuses only somebody it also refuses the organization, so the refusals are written.
  for (const [status, code, text] of [
    [403, 'FORBIDDEN', 'You are not allowed to do this.'],
    [404, 'NOT_FOUND', 'This could not be found.'],
  ] as const) {
    test(`takes the members away when the list is refused: ${code}`, async ({ page }) => {
      const { owner, page: path, url } = await acme([{ name: 'Anna' }]);
      await openAs(page, owner, path);
      await button(page, 'Remove Anna').focus();
      const alert = main(page).getByRole('alert');
      await page.route(url, (route) => refuse(route, status, code));
      await comeBackAndRead(page, url);
      await expect(alert).toHaveText(text);
      await expect(page.locator('[tabindex="-1"]:has(> [role="alert"])')).toBeFocused();
      await expect(main(page)).not.toContainText('@workaholyx.invalid');
      // A read that fails says nothing about it, so it brings nobody back.
      await page.unroute(url);
      await page.route(url, (route) => refuse(route, 429, 'RATE_LIMITED'));
      await comeBackAndRead(page, url);
      await expect(alert).toHaveText(/Too many attempts/);
      await expect(memberRows(page)).toHaveCount(0);
      await page.unroute(url);
      await button(page, 'Try again').click();
      await expect(memberRows(page)).toHaveCount(2);
      await expect(alert).toHaveCount(0);
    });
  }

  test('closes the dialog about a member when the list is refused', async ({ page }) => {
    const { owner, id, page: path, url } = await acme([{ name: 'Anna' }]);
    await openAs(page, owner, path);
    await button(page, 'Remove Anna').click();
    await page.route(url, (route) => refuse(route, 403, 'FORBIDDEN'));
    await page.route(`${LIST}/${id}`, (route) => refuse(route, 429, 'RATE_LIMITED'));
    await comeBackAndRead(page, url);
    await expect(dialog(page)).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText('@workaholyx.invalid');
    await expect(page.locator('h1:focus, [tabindex="-1"]:focus')).toBeVisible();
    await page.unroute(url);
    await page.unroute(`${LIST}/${id}`);
    await main(page).getByRole('button', { name: 'Try again' }).last().click();
    await expect(memberRows(page)).toHaveCount(2);
    await expect(dialog(page)).toHaveCount(0);
  });

  for (const order of ['before', 'after'] as const) {
    test(`says nothing about a member who was asked about ${order} the list is refused`, async ({
      page,
    }) => {
      const setup = await acme([{ name: 'Ben', status: 'DEACTIVATED' }]);
      const { owner, id, page: path, url, members } = setup;
      await openAs(page, owner, path);
      await expect(memberRows(page)).toHaveCount(2);
      if (members[0] !== undefined) await setAccess(id, members[0], 'ACTIVE');
      const answer = await holdAnswer(page, `${url}/*/reactivate`, 'POST');
      await button(page, 'Reactivate Ben').click();
      await answer.arrived;
      if (order === 'before') {
        await answer.release();
        await expect(main(page).getByText('Ben is already active.')).toBeVisible();
      }
      await page.route(url, (route) => refuse(route, 403, 'FORBIDDEN'));
      await comeBackAndRead(page, url);
      await expect(memberRows(page)).toHaveCount(0);
      if (order === 'after') {
        await page.route(url, (route) => refuse(route, 429, 'RATE_LIMITED'));
        const again = page.waitForResponse(url);
        await answer.release();
        await (await again).finished();
        await expect(main(page).getByRole('alert')).toHaveText(/Too many attempts/);
      }
      await expect(main(page)).not.toContainText('Ben');
      if (order === 'after') return;
      await page.unroute(url);
      await button(page, 'Try again').click();
      await expect(memberRows(page)).toHaveCount(2);
      await expect(main(page).getByRole('alert')).toHaveCount(0);
    });
  }

  test('turns to "Access suspended" when only the list was refused', async ({ page }) => {
    const { owner, id, page: path } = await acme(crowd);
    await openAs(page, owner, path);
    await expect(memberRows(page)).toHaveCount(50);
    await setAccess(id, owner, 'DEACTIVATED');
    const requests = await received(async () => {
      await button(page, 'Load more').click();
      await expect(heading(page, 'Access suspended')).toBeFocused();
      await expect(main(page)).not.toContainText('Person');
    });
    expect(requests).toEqual([`GET /organizations/${id}/members`, `GET /organizations/${id}`]);
  });

  test('brings nobody back when a change is answered after the list is refused', async ({
    page,
  }) => {
    const {
      owner,
      page: path,
      url,
    } = await acme([{ name: 'Zoe', status: 'DEACTIVATED' }, ...crowd]);
    await openAs(page, owner, path);
    const answer = await holdAnswer(page, `${url}/*/reactivate`, 'POST');
    await button(page, 'Reactivate Zoe').click();
    await answer.arrived;
    await page.route(
      ({ pathname }) => pathname.endsWith('/members') && pathname.startsWith('/api/'),
      (route) => refuse(route, 403, 'FORBIDDEN'),
    );
    await button(page, 'Load more').click();
    await expect(main(page).getByRole('alert')).toHaveText('You are not allowed to do this.');
    await expect(memberRows(page)).toHaveCount(0);
    // From here on no read says anything, so only the answer of the change could.
    await page.route(url, (route) => refuse(route, 429, 'RATE_LIMITED'));
    const again = page.waitForResponse(url);
    await answer.release();
    await (await again).finished();
    await comeBackAndRead(page, url);
    await expect(memberRows(page)).toHaveCount(0);
    await expect(main(page)).not.toContainText('Zoe');
  });

  test('ends "Load more" when the list is refused after a change', async ({ page }) => {
    const {
      owner,
      page: path,
      url,
    } = await acme([{ name: 'Zoe', status: 'DEACTIVATED' }, ...crowd]);
    await openAs(page, owner, path);
    const next = await holdAnswer(page, `${url}?*`, 'GET');
    await button(page, 'Load more').click();
    await next.arrived;
    await page.route(url, (route) => refuse(route, 403, 'FORBIDDEN'));
    const asked: string[] = [];
    page.on('request', (request) => {
      if (/\/members(\?cursor=|$)/.test(request.url())) asked.push(request.url());
    });
    await button(page, 'Reactivate Zoe').click();
    await expect(main(page).getByRole('alert')).toHaveText('You are not allowed to do this.');
    await next.release();
    await expect(button(page, 'Load more')).toHaveCount(0);
    await comeBackAndRead(page, url);
    expect(asked.filter((each) => each.includes('cursor='))).toEqual([]);
  });

  test('shows no member before the API has answered this visit', async ({ page }) => {
    const { owner, page: path, url } = await acme([{ name: 'Anna' }]);
    await openAs(page, owner, path);
    await expect(memberRows(page)).toHaveCount(2);
    await link(page, 'Overview').click();
    await expect(memberRows(page)).toHaveCount(0);
    const answer = await holdAnswer(page, url, 'GET');
    await link(page, 'Members').click();
    await answer.arrived;
    await expect(main(page).getByRole('status', { name: 'Loading' })).toBeVisible();
    await expect(main(page)).not.toContainText('@workaholyx.invalid');
    await answer.release();
    await expect(memberRows(page)).toHaveCount(2);
  });

  for (const colorScheme of ['dark', 'light'] as const) {
    test(`is accessible, by keyboard and on a phone: ${colorScheme}`, async ({ page }) => {
      // Without a place to break.
      const longest = 'W'.repeat(100);
      const { owner, page: path } = await acme([
        { name: longest, email: `${'w'.repeat(200)}${String(Date.now())}@workaholyx.invalid` },
        { name: 'Ben', status: 'DEACTIVATED' },
      ]);
      await page.emulateMedia({ colorScheme });
      const phone = { width: 390, height: 844 };
      const check = async () => {
        for (const size of [{ width: 1280, height: 800 }, phone]) {
          await page.setViewportSize(size);
          await expectAccessible(page);
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(size.width);
        }
      };
      await openAs(page, owner, path);
      await expect(memberRows(page)).toHaveCount(3);
      await check();
      for (const name of [`Deactivate ${longest}`, `Remove ${longest}`, 'Reactivate Ben']) {
        await expectFingerSize(button(page, name));
      }
      await expectFingerSize(link(page, 'Members'));
      for (const target of [
        link(page, 'Members'),
        link(page, 'Settings'),
        button(page, `Deactivate ${longest}`),
      ]) {
        while (!(await target.evaluate((element) => element === document.activeElement))) {
          await page.keyboard.press('Tab');
        }
      }
      await page.keyboard.press('Enter');
      await expect(inDialog(page, 'Cancel')).toBeFocused();
      await check();
      await expectFingerSize(inDialog(page, 'Deactivate'));
      await page.keyboard.press('Tab');
      await page.keyboard.press('Enter');
      await expect(row(page, longest)).toBeFocused();
      await expect(row(page, longest)).toContainText('Deactivated');
    });
  }
});
