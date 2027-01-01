// Boards of a workspace: the list on its page, creating one, its settings, and the bar on a
// board's address. Nothing is stood in for, except where a test says so.
import { expect, type Page, type Route, test } from '@playwright/test';
import { expectAccessible } from './accessible';
import { accountMenu } from './account-menu';
import { clientAddress, verifiedAccount } from './accounts';
import { sessionOf } from './google-stand-in';
import {
  addToWorkspace,
  archiveBoard,
  boardsOf,
  button,
  heading,
  holdAnswer,
  holdCreate,
  insertedBoard,
  insertedOrganization,
  insertedWorkspace,
  insertMembers,
  link,
  main,
  openAs,
  received,
  refuse,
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
    await expect(heading(page, 'Design')).toBeFocused();
    await expect(rows(page)).toHaveText(['Q1 closeJanuary to MarchSettings']);
    expect(await boardsOf(workspace)).toEqual([
      { name: 'Q1 close', description: 'January to March' },
    ]);
    // The form is not kept in the history.
    await page.goBack();
    await expect(heading(page, 'New board')).toHaveCount(0);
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
    await expect(page).toHaveURL(`${webOrigin()}/boards/${other}/settings`);
    await expect(heading(page, 'Board settings')).toBeFocused();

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
