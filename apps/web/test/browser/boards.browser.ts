// Boards of a workspace: the list on its page, creating one, its settings, and the bar on a
// board's address. Nothing is stood in for, except where a test says so.
import { expect, type Page, type Route, test } from '@playwright/test';
import { expectAccessible, settled } from './accessible';
import { accountMenu } from './account-menu';
import { clientAddress, verifiedAccount } from './accounts';
import { expectFingerSize } from './finger-size';
import { sessionOf } from './google-stand-in';
import {
  addToWorkspace,
  archiveBoard,
  boardsOf,
  button,
  comeBack,
  comeBackAndRead,
  deactivateInWorkspace,
  heading,
  holdAnswer,
  holdCreate,
  insertedBoard,
  insertedOrganization,
  insertedWorkspace,
  insertMembers,
  link,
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

const rows = (page: Page) => page.getByRole('list', { name: 'Boards' }).getByRole('listitem');
const name = (page: Page) => page.getByLabel('Name', { exact: true });
const description = (page: Page) => page.getByLabel('Description (optional)', { exact: true });
const location = (page: Page) => page.getByRole('navigation', { name: 'Location' });
const switcher = (page: Page, current: string) =>
  location(page).getByRole('button', { name: current });
const items = (page: Page) => page.getByRole('menu').getByRole('menuitem');
const settingsOf = (page: Page, board: string) => link(page, `Settings of ${board}`);
const MAY_EXIST = /the board may exist already/;
const READ_ONLY = 'Archived — read-only';
const CLEAR = 'rgba(0, 0, 0, 0)';

type Who = 'an owner' | 'a member' | 'an organization owner without a role';

/** A workspace "Design" as `who` sees it. `owner` is its Workspace Owner. */
async function workspaceAs(who: Who) {
  const account = await verifiedAccount();
  const organization = await insertedOrganization({
    member: account,
    name: 'Acme',
    role: who === 'a member' ? 'MEMBER' : 'OWNER',
  });
  let owner: { name: string; email: string } = account;
  if (who !== 'an owner') {
    const [other] = await insertMembers(organization, [{ name: 'Other Person' }]);
    if (other === undefined) throw new Error('No member was inserted.');
    owner = other;
  }
  const workspace = await insertedWorkspace(organization, owner, 'Design');
  if (who === 'a member') await addToWorkspace(organization, workspace, account);
  return { account, owner, organization, workspace };
}

test.describe('the list of boards', () => {
  test('lists every board of the workspace, more than one page', async ({ page }) => {
    const { account, workspace } = await workspaceAs('an owner');
    for (let number = 1; number <= 51; number += 1) {
      await insertedBoard(workspace, account, { name: `Board ${String(number)}` });
    }
    await openAs(page, account, `/workspaces/${workspace}`);
    await expect(rows(page)).toHaveCount(50);
    await button(page, 'Load more').click();
    await expect(rows(page)).toHaveCount(51);
    await expect(rows(page).last()).toContainText('Board 51');
  });

  test('reads the list again after the clock of the device was set back', async ({ page }) => {
    const { account, workspace } = await workspaceAs('an owner');
    await insertedBoard(workspace, account, { name: 'First' });
    await openAs(page, account, `/workspaces/${workspace}`);
    await link(page, 'First').click();
    await expect(heading(page, 'First')).toBeVisible();
    await insertedBoard(workspace, account, { name: 'While away' });
    // What was read before now lies in the future.
    await page.clock.setSystemTime(new Date(Date.now() - 60 * 60_000));
    await page.goBack();
    await expect(rows(page)).toHaveCount(2);
  });

  test('marks an archived board', async ({ page }) => {
    const { account, workspace } = await workspaceAs('an owner');
    await insertedBoard(workspace, account, { name: 'Open', description: 'Still in work' });
    const old = await insertedBoard(workspace, account, { name: 'Old' });
    await archiveBoard(old, account);
    await openAs(page, account, `/workspaces/${workspace}`);
    await expect(rows(page)).toHaveText(['OpenStill in workSettings', 'OldArchivedSettings']);
    await expectAccessible(page);
  });

  for (const who of ['an owner', 'a member', 'an organization owner without a role'] as const) {
    test(`offers the controls to a workspace owner only: ${who}`, async ({ page }) => {
      const { account, owner, workspace } = await workspaceAs(who);
      await insertedBoard(workspace, { email: owner.email }, { name: 'Q1 close' });
      await openAs(page, account, `/workspaces/${workspace}`);
      await expect(rows(page)).toContainText(['Q1 close']);
      const count = who === 'an owner' ? 1 : 0;
      await expect(link(page, 'New board')).toHaveCount(count);
      await expect(settingsOf(page, 'Q1 close')).toHaveCount(count);
    });
  }

  for (const who of ['a member', 'an organization owner without a role'] as const) {
    test(`tells ${who} that only a workspace owner can create a board`, async ({ page }) => {
      const { account, workspace } = await workspaceAs(who);
      await openAs(page, account, `/workspaces/${workspace}/boards/new`);
      await expect(
        main(page).getByText('Only an owner of the workspace can create a board.'),
      ).toBeVisible();
      await expect(button(page, 'Create board')).toHaveCount(0);
    });
  }

  test('opens the board from its row, and its settings from the link', async ({ page }) => {
    const { account, workspace } = await workspaceAs('an owner');
    const id = await insertedBoard(workspace, account, {
      name: 'Q1 close',
      description: 'January to March',
    });
    await openAs(page, account, `/workspaces/${workspace}`);
    await expect(settingsOf(page, 'Q1 close')).toBeVisible();
    // By its place, as a person clicks: `click()` would wait for what covers it to go.
    const settings = await settingsOf(page, 'Q1 close').boundingBox();
    await page.mouse.click((settings?.x ?? 0) + 10, (settings?.y ?? 0) + 10);
    await expect(page).toHaveURL(`${webOrigin()}/boards/${id}/settings`);
    await expect(heading(page, 'Board settings')).toBeFocused();
    await page.goBack();
    // Anywhere on the row, not only on the name.
    const text = await rows(page).getByText('January to March').boundingBox();
    await page.mouse.click((text?.x ?? 0) + 5, (text?.y ?? 0) + 5);
    await expect(page).toHaveURL(`${webOrigin()}/boards/${id}`);
    await expect(heading(page, 'Q1 close')).toBeFocused();
  });

  test('lights up a row, and its settings apart from it', async ({ page }) => {
    const { account, workspace } = await workspaceAs('an owner');
    await insertedBoard(workspace, account, { name: 'Q1 close', description: 'January to March' });
    await openAs(page, account, `/workspaces/${workspace}`);
    const row = rows(page).first();
    const settings = settingsOf(page, 'Q1 close');
    await expect(row).toHaveCSS('background-color', CLEAR);
    await row.hover();
    await expect(row).not.toHaveCSS('background-color', CLEAR);
    await expect(settings).toHaveCSS('background-color', CLEAR);
    await settings.hover();
    await settled(page);
    const color = await row.evaluate((element) => getComputedStyle(element).backgroundColor);
    expect(color).not.toBe(CLEAR);
    await expect(settings).not.toHaveCSS('background-color', CLEAR);
    await expect(settings).not.toHaveCSS('background-color', color);
  });

  test('lights up no row that opens nothing', async ({ page }) => {
    const { account, workspace } = await workspaceAs('an owner');
    await openAs(page, account, `/workspaces/${workspace}/members`);
    const row = page.getByRole('list', { name: 'Members' }).getByRole('listitem');
    await expect(row).toContainText(account.name);
    await row.hover();
    await settled(page);
    await expect(row).toHaveCSS('background-color', CLEAR);
  });

  test('gives a deactivated workspace owner no control', async ({ page }) => {
    const { account, owner, organization, workspace } = await workspaceAs(
      'an organization owner without a role',
    );
    await addToWorkspace(organization, workspace, account, 'OWNER', 'DEACTIVATED');
    const id = await insertedBoard(workspace, { email: owner.email }, { name: 'Q1 close' });
    await openAs(page, account, `/workspaces/${workspace}`);
    await expect(rows(page)).toContainText(['Q1 close']);
    await expect(link(page, 'New board')).toHaveCount(0);
    await expect(settingsOf(page, 'Q1 close')).toHaveCount(0);
    await open(page, `/boards/${id}/settings`);
    await expect(main(page).locator('dd')).toHaveText(['Q1 close', 'No description.']);
    await expect(button(page, 'Save changes')).toHaveCount(0);
  });

  test('says why a pending workspace has no boards', async ({ page }) => {
    const account = await verifiedAccount();
    const organization = await insertedOrganization({ member: account, name: 'Acme' });
    const workspace = await insertedWorkspace(organization, undefined, 'Design');
    await openAs(page, account, `/workspaces/${workspace}`);
    await expect(
      main(page).getByText('Boards can be created once the workspace is active.'),
    ).toBeVisible();
    await expect(link(page, 'New board')).toHaveCount(0);
  });
});

test.describe('a new board', () => {
  test('creates a board from the empty list', async ({ page }) => {
    const { account, workspace } = await workspaceAs('an owner');
    await openAs(page, account, `/workspaces/${workspace}`);
    await expect(main(page).getByRole('heading', { name: 'No boards yet' })).toBeVisible();
    await expect(link(page, 'New board')).toHaveCount(1);
    await link(page, 'New board').click();
    await expect(heading(page, 'New board')).toBeFocused();
    await expectAccessible(page);
    await name(page).fill('Q1 close');
    await description(page).fill('January to March');
    await button(page, 'Create board').click();
    await expect(heading(page, 'Q1 close')).toBeFocused();
    await expect(page).toHaveURL(/\/boards\/[0-9a-f-]{36}$/);
    expect(await boardsOf(workspace)).toEqual([
      { name: 'Q1 close', description: 'January to March' },
    ]);
    // The form is not kept in the history.
    await page.goBack();
    await expect(heading(page, 'Design')).toBeVisible();
    await expect(rows(page)).toHaveText(['Q1 closeJanuary to MarchSettings']);
  });

  test('opens the new board of a workspace with more than one page of them', async ({ page }) => {
    const { account, workspace } = await workspaceAs('an owner');
    for (let number = 1; number <= 51; number += 1) {
      await insertedBoard(workspace, account, { name: `Board ${String(number)}` });
    }
    await openAs(page, account, `/workspaces/${workspace}/boards/new`);
    await name(page).fill('Q1 close');
    await button(page, 'Create board').click();
    await expect(heading(page, 'Q1 close')).toBeFocused();
    await expect(switcher(page, 'Q1 close')).toBeVisible();
  });

  test('leaves the form with Cancel, and makes no board', async ({ page }) => {
    const { account, workspace } = await workspaceAs('an owner');
    await openAs(page, account, `/workspaces/${workspace}/boards/new`);
    await name(page).fill('Q1 close');
    await link(page, 'Cancel').click();
    await expect(heading(page, 'Design')).toBeFocused();
    await expect(page).toHaveURL(`${webOrigin()}/workspaces/${workspace}`);
    expect(await boardsOf(workspace)).toEqual([]);
  });

  test('keeps Cancel off while the board is being created', async ({ page }) => {
    const { account, workspace } = await workspaceAs('an owner');
    await openAs(page, account, `/workspaces/${workspace}/boards/new`);
    const request = await holdCreate(page, `**/api/workspaces/${workspace}/boards`);
    await name(page).fill('Q1 close');
    await button(page, 'Create board').click();
    await request.arrived;
    const cancel = link(page, 'Cancel');
    await expect(cancel).toHaveAttribute('aria-disabled', 'true');
    await cancel.focus();
    await page.keyboard.press('Enter');
    // Playwright counts `aria-disabled` as disabled, and would wait.
    await cancel.click({ force: true });
    await expect(cancel).toBeFocused();
    // The form would not be there to say this if either had led away.
    request.end((route) => refuse(route, 500, 'INTERNAL_ERROR'));
    await expect(main(page).getByText(MAY_EXIST)).toBeVisible();
    await expect(cancel).not.toHaveAttribute('aria-disabled');
    await cancel.click();
    await expect(heading(page, 'Design')).toBeFocused();
  });

  const lost = async (route: Route) => {
    await route.fetch();
    await route.abort();
  };

  for (const [what, end, stored] of [
    ['no answer', lost, 1],
    ['a 500', (route: Route) => refuse(route, 500, 'INTERNAL_ERROR'), 0],
  ] as const) {
    test(`says after ${what} that the board may exist, and lists them`, async ({ page }) => {
      const { account, workspace } = await workspaceAs('an owner');
      await openAs(page, account, `/workspaces/${workspace}/boards/new`);
      let posts = 0;
      page.on('request', (request) => {
        if (request.method() === 'POST') posts += 1;
      });
      const request = await holdCreate(page, `**/api/workspaces/${workspace}/boards`);
      await name(page).fill('Q1 close');
      await button(page, 'Create board').click();
      await request.arrived;
      request.end(end);
      await expect(main(page).getByText(MAY_EXIST)).toBeVisible();
      await expect(
        main(page).getByText('We could not find out whether the board was created.'),
      ).toBeVisible();
      if (stored === 0)
        await expect(main(page).getByText('There are no boards yet.')).toBeVisible();
      else await expect(rows(page)).toContainText(['Q1 close']);
      await expect(name(page)).toHaveValue('Q1 close');
      expect(posts).toBe(1);
      expect(await boardsOf(workspace)).toHaveLength(stored);
    });
  }
});

test.describe('the settings of a board', () => {
  async function board(who: Who = 'an owner') {
    const team = await workspaceAs(who);
    const id = await insertedBoard(
      team.workspace,
      { email: team.owner.email },
      { name: 'Q1 close', description: 'January to March' },
    );
    return { ...team, id };
  }

  test('changes the name and clears the description', async ({ page }) => {
    const { account, workspace, id } = await board();
    await openAs(page, account, `/workspaces/${workspace}`);
    await settingsOf(page, 'Q1 close').click();
    await expect(heading(page, 'Board settings')).toBeFocused();
    await expectAccessible(page);
    await name(page).fill('Q2 close');
    await description(page).fill('');
    await button(page, 'Save changes').click();
    await expect(main(page).getByText('Your changes are saved.')).toBeVisible();
    expect(await boardsOf(workspace)).toEqual([{ name: 'Q2 close', description: null }]);
    await expect(switcher(page, 'Q2 close')).toBeVisible();
    await expect(page).toHaveURL(`${webOrigin()}/boards/${id}/settings`);
  });

  for (const [who, archived] of [
    ['a member', false],
    ['an organization owner without a role', false],
    ['an owner', true],
  ] as const) {
    const state = archived ? 'an archived' : 'an open';
    test(`shows text to ${who} of ${state} board`, async ({ page }) => {
      const { account, owner, id } = await board(who);
      if (archived) await archiveBoard(id, owner);
      await openAs(page, account, `/boards/${id}/settings`);
      await expect(main(page).locator('dd')).toHaveText(['Q1 close', 'January to March']);
      await expect(button(page, 'Save changes')).toHaveCount(0);
      await expect(main(page).getByText(READ_ONLY)).toHaveCount(archived ? 1 : 0);
    });
  }

  test('reads again with one "Try again" all that failed', async ({ page }) => {
    const { account, workspace, id } = await board();
    await openAs(page, account, `/boards/${id}/settings`);
    await expect(heading(page, 'Board settings')).toBeVisible();
    const urls = [`**/api/boards/${id}`, `**/api/workspaces/${workspace}`];
    for (const url of urls) await page.route(url, (route) => refuse(route, 429, 'RATE_LIMITED'));
    for (const url of urls) await comeBackAndRead(page, url);
    for (const url of urls) await page.unroute(url);
    const reads = await received(async () => {
      await button(page, 'Try again').click();
      await expect(main(page).getByRole('alert')).toHaveCount(0);
    });
    expect(reads.sort()).toEqual([`GET /boards/${id}`, `GET /workspaces/${workspace}`]);
  });

  test('says that the board was archived meanwhile', async ({ page }) => {
    const { account, id } = await board();
    await openAs(page, account, `/boards/${id}/settings`);
    await name(page).fill('Q2 close');
    await archiveBoard(id, account);
    // The read that follows would take the form, and its error, away.
    const read = await holdAnswer(page, `**/api/boards/${id}`, 'GET');
    await button(page, 'Save changes').click();
    await expect(
      main(page).getByText('This board is archived, so it can no longer be changed.'),
    ).toBeVisible();
    await read.release();
    await expect(main(page).getByText(READ_ONLY)).toBeVisible();
    await expect(button(page, 'Save changes')).toHaveCount(0);
  });
});

test.describe('the location on a board', () => {
  test('shows the workspace and the board, each with its menu', async ({ page }) => {
    const { account, organization, workspace } = await workspaceAs('an owner');
    await insertedWorkspace(organization, account, 'Beta');
    const id = await insertedBoard(workspace, account, { name: 'Q1 close' });
    const other = await insertedBoard(workspace, account, { name: 'Vendors' });
    await archiveBoard(await insertedBoard(workspace, account, { name: 'Year end' }), account);
    // As the API is asked, without the web app's `/api`.
    const opening = await received(async () => {
      await openAs(page, account, `/boards/${id}/settings`);
      await expect(switcher(page, 'Design')).toBeVisible();
      await expect(switcher(page, 'Q1 close')).toBeVisible();
    });
    expect(opening).not.toContain(`GET /organizations/${organization}`);
    expect(opening).not.toContain(`GET /workspaces/${workspace}/boards`);

    await switcher(page, 'Q1 close').click();
    await expect(items(page)).toHaveText(['All boards', 'Vendors', 'Year endArchived']);
    await expectAccessible(page);
    await items(page).filter({ hasText: 'Vendors' }).click();
    await expect(page).toHaveURL(`${webOrigin()}/boards/${other}`);
    await expect(heading(page, 'Vendors')).toBeFocused();

    await switcher(page, 'Design').click();
    await expect(items(page)).toHaveText(['All workspaces', 'Beta']);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);

    await switcher(page, 'Vendors').click();
    await items(page).filter({ hasText: 'All boards' }).click();
    await expect(heading(page, 'Design')).toBeFocused();
    await expect(location(page).getByRole('button')).toHaveText(['Design']);
  });

  /** A board's settings, whose page reads no organization, and that organization's address. */
  async function onABoard(page: Page) {
    const { account, organization, workspace } = await workspaceAs('an owner');
    await insertedWorkspace(organization, account, 'Beta');
    const id = await insertedBoard(workspace, account, { name: 'Q1 close' });
    await openAs(page, account, `/boards/${id}/settings`);
    await expect(switcher(page, 'Design')).toBeVisible();
    return { organizationUrl: `**/api/organizations/${organization}` };
  }

  test('waits for the organization in the workspace menu of a board', async ({ page }) => {
    const { organizationUrl } = await onABoard(page);
    const read = await holdAnswer(page, organizationUrl, 'GET');
    await switcher(page, 'Design').click();
    await read.arrived;
    // Which workspaces the person may open is not known yet.
    await expect(items(page).first()).toHaveText('All workspaces');
    await expect(page.getByRole('menu').getByRole('status', { name: 'Loading' })).toBeVisible();
    await expect(items(page).filter({ hasText: 'Beta' })).toHaveCount(0);
    await read.release();
    await expect(items(page)).toHaveText(['All workspaces', 'Beta']);
  });

  test('takes the location away when the organization of a board is refused', async ({ page }) => {
    const { organizationUrl } = await onABoard(page);
    await page.route(organizationUrl, (route) => refuse(route, 403, 'FORBIDDEN'));
    await switcher(page, 'Design').click();
    await expect(location(page)).toHaveCount(0);
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(page.getByRole('banner')).not.toContainText('Design');
  });

  test('tells that access to the organization is gone, and brings the location back with it', async ({
    page,
  }) => {
    const { account, owner, organization, workspace } = await workspaceAs('a member');
    const id = await insertedBoard(workspace, { email: owner.email }, { name: 'Q1 close' });
    await openAs(page, account, `/boards/${id}/settings`);
    await expect(switcher(page, 'Design')).toBeVisible();
    await setAccess(organization, account, 'DEACTIVATED');
    await switcher(page, 'Design').press('Enter');
    await expect(heading(page, 'Access suspended')).toBeFocused();
    await expect(location(page)).toHaveCount(0);
    await setAccess(organization, account, 'ACTIVE');
    await comeBack(page);
    await expect(heading(page, 'Board settings')).toBeVisible();
    await expect(switcher(page, 'Design')).toBeVisible();
  });

  test('tells that access is gone when the list of boards is refused', async ({ page }) => {
    const { account, owner, workspace } = await workspaceAs('a member');
    const id = await insertedBoard(workspace, { email: owner.email }, { name: 'Q1 close' });
    await openAs(page, account, `/boards/${id}/settings`);
    await expect(switcher(page, 'Q1 close')).toBeVisible();
    await deactivateInWorkspace(workspace, account);
    await switcher(page, 'Q1 close').click();
    await expect(heading(page, 'Access suspended')).toBeFocused();
  });

  test('says that the board menu holds the first page only', async ({ page }) => {
    const { account, workspace } = await workspaceAs('an owner');
    const id = await insertedBoard(workspace, account, { name: 'Board 1' });
    for (let number = 2; number <= 51; number += 1) {
      await insertedBoard(workspace, account, { name: `Board ${String(number)}` });
    }
    await openAs(page, account, `/boards/${id}/settings`);
    await switcher(page, 'Board 1').click();
    await expect(
      page.getByRole('menu').getByText('More boards are listed under All boards.'),
    ).toBeVisible();
  });

  test('keeps the chip of a long board whole in the menu', async ({ page }) => {
    const { account, workspace } = await workspaceAs('an owner');
    const id = await insertedBoard(workspace, account, { name: 'Q1 close' });
    const long = await insertedBoard(workspace, account, { name: 'Q'.repeat(100) });
    await archiveBoard(long, account);
    await openAs(page, account, `/boards/${id}/settings`);
    await switcher(page, 'Q1 close').click();
    const chip = page.getByRole('menu').getByText('Archived', { exact: true });
    await expect(chip).toBeVisible();
    // One line of a caption and the chip's padding.
    expect((await chip.boundingBox())?.height).toBeLessThan(30);
  });

  test('cuts a long name in the bar, not the short one beside it', async ({ page }) => {
    const { account, organization } = await workspaceAs('an owner');
    const long = 'W'.repeat(100);
    const workspace = await insertedWorkspace(organization, account, long);
    const id = await insertedBoard(workspace, account, { name: 'Q1 close' });
    await page.setViewportSize({ width: 768, height: 800 });
    await openAs(page, account, `/boards/${id}/settings`);
    const short = switcher(page, 'Q1 close').locator('span');
    await expect(short).toBeVisible();
    expect(await short.evaluate((span) => span.scrollWidth - span.clientWidth)).toBe(0);
    // The arrows of the menus keep their size.
    for (const part of [long, 'Q1 close']) {
      await expect(switcher(page, part).locator('svg')).toHaveCSS('width', '16px');
    }
  });

  test('never shows the board of the person before', async ({ page, context }) => {
    const { account, workspace } = await workspaceAs('an owner');
    const id = await insertedBoard(workspace, account, { name: 'Secret plan' });
    const other = await verifiedAccount('Person B');
    await openAs(page, account, `/boards/${id}/settings`);
    await expect(switcher(page, 'Secret plan')).toBeVisible();
    await sessionOf(context, other);
    // What was read for A would show until B's own read is answered, so that answer is held.
    const read = await holdAnswer(page, `**/api/boards/${id}`, 'GET');
    // The window getting the focus is when the page asks again who is signed in.
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(accountMenu(page)).toHaveAccessibleName('Account menu, PB');
    // At once, and still once B's read is under way.
    await expect(page.locator('body')).not.toContainText('Secret plan');
    await read.arrived;
    await expect(location(page)).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText('Secret plan');
    await read.release();
    await expect(heading(page, 'Page not found')).toBeVisible();
    await expect(location(page)).toHaveCount(0);
    await expect(page.getByRole('banner')).not.toContainText('Secret plan');
  });
});

for (const scheme of ['dark', 'light'] as const) {
  test(`is accessible, by keyboard and on a phone: ${scheme}`, async ({ page }) => {
    const { account, workspace } = await workspaceAs('an owner');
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
    const tabTo = async (target: ReturnType<typeof link>) => {
      for (let steps = 0; steps < 20; steps += 1) {
        await page.keyboard.press('Tab');
        if (await target.evaluate((element) => element === document.activeElement)) return;
      }
      await expect(target).toBeFocused();
    };
    // The longest texts, without a place to break.
    const [boardName, longText] = ['B'.repeat(100), 'd'.repeat(1000)];
    const old = await insertedBoard(workspace, account, { name: 'Old', description: longText });
    await archiveBoard(old, account);

    await openAs(page, account, `/workspaces/${workspace}`);
    await expect(rows(page)).toHaveCount(1);
    await check();
    await expectFingerSize(link(page, 'New board'));
    await expectFingerSize(settingsOf(page, 'Old'));
    await tabTo(link(page, 'New board'));
    await page.keyboard.press('Enter');

    await expect(heading(page, 'New board')).toBeFocused();
    await tabTo(name(page));
    await page.keyboard.press('Enter');
    await expect(name(page)).toHaveAttribute('aria-invalid', 'true');
    await check();
    for (const target of [
      name(page),
      description(page),
      button(page, 'Create board'),
      link(page, 'Cancel'),
    ])
      await expectFingerSize(target);
    await page.keyboard.type(boardName);
    await tabTo(button(page, 'Create board'));
    await page.keyboard.press('Space');

    await expect(heading(page, boardName)).toBeFocused();
    await open(page, `/workspaces/${workspace}`);
    await expect(rows(page)).toHaveCount(2);
    await check();
    await tabTo(settingsOf(page, boardName));
    await page.keyboard.press('Enter');

    await expect(heading(page, 'Board settings')).toBeFocused();
    await check();
    for (const target of [name(page), description(page), button(page, 'Save changes')])
      await expectFingerSize(target);
    await tabTo(button(page, 'Save changes'));

    // An archived board is text.
    await open(page, `/boards/${old}/settings`);
    await expect(main(page).getByText(READ_ONLY)).toBeVisible();
    await check();
  });
}
