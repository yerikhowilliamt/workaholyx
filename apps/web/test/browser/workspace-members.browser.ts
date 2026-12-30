// The members of a workspace, its reviewers, and leaving it. Nothing is stood in for, except where
// a test says so.
import { expect, type Page, test } from '@playwright/test';
import { expectAccessible } from './accessible';
import { accountMenu } from './account-menu';
import { clientAddress, verifiedAccount } from './accounts';
import { expectFingerSize } from './finger-size';
import { sessionOf } from './google-stand-in';
import {
  addToWorkspace,
  button,
  changes,
  comeBack,
  deactivateInWorkspace,
  heading,
  holdAnswer,
  insertMembers,
  link,
  main,
  openAs,
  received,
  refuse,
  setAccess,
  setReviewer,
} from './organizations';
import { webOrigin } from './stack';
import { team } from './workspace-team';

test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': clientAddress() });
});

const rows = (page: Page) => page.getByRole('list', { name: 'Members' }).getByRole('listitem');
const row = (page: Page, name: string) => rows(page).filter({ hasText: name });
const dialog = (page: Page) => page.getByRole('dialog');
const inDialog = (page: Page, name: string) =>
  dialog(page).getByRole('button', { name, exact: true });
/** The message above the list. */
const message = (page: Page) => page.locator('[tabindex="-1"]:has(> [role="alert"])');
const actions = (page: Page, name: string) => row(page, name).getByRole('button');

/** The settings of a workspace as somebody reads them who cannot change them. */
async function expectSettingsAsText(page: Page): Promise<void> {
  await expect(main(page).getByRole('definition').filter({ hasText: 'Design' })).toBeVisible();
  for (const role of ['textbox', 'combobox', 'switch'] as const) {
    await expect(main(page).getByRole(role)).toHaveCount(0);
  }
  await expect(button(page, 'Save changes')).toHaveCount(0);
}

test('shows every reader the members, without their addresses', async ({ page }) => {
  const { olivia, wanda, mia, address } = await team();
  for (const reader of [mia, wanda, olivia]) {
    await openAs(page, reader, `${address}/members`);
    await expect(rows(page)).toHaveCount(2);
    await expect(row(page, 'Wanda Lead')).toContainText('Owner · Active · Joined');
    await expect(row(page, 'Mia Member')).toContainText('Member · Active · Joined');
    await expect(main(page)).not.toContainText('@');
  }
});

test('tells who can invite how a member becomes an owner', async ({ page }) => {
  const { olivia, wanda, mia, address } = await team();
  const how = main(page).getByText(
    'A member becomes an owner by accepting an invitation as an owner.',
  );
  for (const [person, count] of [
    [wanda, 1],
    [olivia, 1],
    [mia, 0],
  ] as const) {
    await openAs(page, person, `${address}/members`);
    await expect(rows(page)).toHaveCount(2);
    await expect(how).toHaveCount(count);
  }
});

test('keeps a word of a name whole beside the buttons of its row', async ({ page }) => {
  const { wanda, workspace, organization, address } = await team();
  const [person] = await insertMembers(organization, [{ name: 'Bartholomew' }]);
  if (person === undefined) throw new Error('No member.');
  await addToWorkspace(organization, workspace, person);
  await setReviewer(workspace, person, true);
  await openAs(page, wanda, `${address}/members`);
  const name = row(page, 'Bartholomew').getByText('Bartholomew', { exact: true });
  for (const width of [768, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(actions(page, 'Bartholomew')).toHaveCount(3);
    const lines = await name.evaluate(
      (element) => element.clientHeight / parseFloat(getComputedStyle(element).lineHeight),
    );
    expect(lines).toBeLessThan(1.5);
  }
});

test('lays nothing over the rest of a row with a long name and both marks', async ({ page }) => {
  const { wanda, workspace, organization, address } = await team();
  const name = 'Christopher Alexander Montgomery-Fitzgerald';
  const [person] = await insertMembers(organization, [{ name, status: 'DEACTIVATED' }]);
  if (person === undefined) throw new Error('No member.');
  await addToWorkspace(organization, workspace, person, 'MEMBER', 'DEACTIVATED');
  await setReviewer(workspace, person, true);
  await openAs(page, wanda, `${address}/members`);
  await expect(row(page, name)).toContainText('Deactivated in the organization');
  for (const width of [768, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    // The parts stand side by side: none meets the next one, and none spills out of its own box.
    const clashes = await row(page, name).evaluate((element) => {
      const parts = [...element.children] as HTMLElement[];
      return parts.filter((part, index) => {
        const next = parts[index + 1];
        const meets =
          next !== undefined &&
          part.getBoundingClientRect().right > next.getBoundingClientRect().left + 0.5;
        return meets || part.scrollWidth > part.clientWidth;
      }).length;
    });
    expect(clashes).toBe(0);
  }
});

test('reads the workspace again when the list is refused', async ({ page }) => {
  const { wanda, workspace, address } = await team();
  await openAs(page, wanda, address);
  await expect(link(page, 'Members')).toBeVisible();
  await page.route(`**/api/workspaces/${workspace}/members`, (route) =>
    refuse(route, 403, 'FORBIDDEN'),
  );
  // Opening a section reads only what the section shows.
  const reread = page.waitForRequest(`**/api/workspaces/${workspace}`);
  await link(page, 'Members').click();
  await reread;
});

test('tells the two deactivations apart', async ({ page }) => {
  const { wanda, mia, organization, workspace, address } = await team();
  const [anna] = await insertMembers(organization, [{ name: 'Anna' }]);
  if (anna === undefined) throw new Error('No member.');
  await addToWorkspace(organization, workspace, anna);
  await setAccess(organization, anna, 'DEACTIVATED');
  await deactivateInWorkspace(workspace, mia);
  await openAs(page, wanda, `${address}/members`);
  const elsewhere = 'Deactivated in the organization';
  await expect(row(page, 'Anna')).toContainText(elsewhere);
  await expect(row(page, 'Anna')).toContainText('Active');
  await expect(row(page, 'Mia Member')).toContainText('Deactivated');
  await expect(row(page, 'Mia Member')).not.toContainText(elsewhere);
});

test('offers the actions to an owner, and never on themself', async ({ page }) => {
  const { olivia, wanda, mia, address } = await team();
  await openAs(page, wanda, `${address}/members`);
  await expect(button(page, 'Deactivate Mia Member')).toBeVisible();
  await expect(button(page, 'Remove Mia Member')).toBeVisible();
  await expect(button(page, 'Deactivate Wanda Lead')).toHaveCount(0);
  await openAs(page, olivia, `${address}/members`);
  await expect(button(page, 'Remove Mia Member')).toBeVisible();
  await expect(button(page, 'Remove Wanda Lead')).toBeVisible();
  await openAs(page, mia, `${address}/members`);
  await expect(rows(page)).toHaveCount(2);
  await expect(rows(page).getByRole('button')).toHaveCount(0);
});

test('asks before it takes away access, and says what stays', async ({ page }) => {
  const { wanda, address } = await team();
  await openAs(page, wanda, `${address}/members`);
  const stays =
    'An owner of the organization can still open the workspace, and their invitations stay.';
  for (const [action, text] of [
    [
      'Deactivate',
      `Mia Member can no longer work in Design until an owner reactivates them. Their membership in the organization stays. Invitations to this workspace they have sent that nobody has accepted yet are cancelled for good, also after a reactivation. ${stays}`,
    ],
    [
      'Remove',
      `Mia Member's membership in Design ends. Their membership in the organization stays. Invitations to this workspace they have sent that nobody has accepted yet are cancelled. To come back, they need a new invitation. ${stays}`,
    ],
  ] as const) {
    await button(page, `${action} Mia Member`).click();
    await expect(dialog(page)).toContainText(text);
    await inDialog(page, 'Cancel').click();
    await expect(dialog(page)).toHaveCount(0);
  }
  await button(page, 'Remove Mia Member').click();
  await inDialog(page, 'Remove').click();
  await expect(rows(page)).toHaveCount(1);
});

test('lets only a Workspace Owner choose reviewers, themself included', async ({ page }) => {
  const { olivia, wanda, mia, organization, workspace, address } = await team();
  const reviewing = rows(page).getByRole('button', { name: /reviewer/ });
  await openAs(page, wanda, `${address}/members`);
  await expect(reviewing).toHaveCount(2);
  for (const name of ['Wanda Lead', 'Mia Member']) {
    await button(page, `Make reviewer ${name}`).click();
    await expect(row(page, name)).toContainText('Reviewer · Joined');
    // The button says something else now.
    await expect(row(page, name)).toBeFocused();
    await expect(button(page, `Revoke reviewer ${name}`)).toBeVisible();
  }
  await button(page, 'Revoke reviewer Mia Member').click();
  await expect(row(page, 'Mia Member')).not.toContainText('Reviewer ·');
  await openAs(page, mia, `${address}/members`);
  await expect(rows(page)).toHaveCount(2);
  await expect(reviewing).toHaveCount(0);
  await openAs(page, olivia, `${address}/members`);
  await expect(button(page, 'Remove Mia Member')).toBeVisible();
  await expect(reviewing).toHaveCount(0);
  // Nor with an owner's role that is deactivated.
  await addToWorkspace(organization, workspace, olivia, 'OWNER', 'DEACTIVATED');
  await openAs(page, olivia, `${address}/members`);
  await expect(rows(page)).toHaveCount(3);
  await expect(reviewing).toHaveCount(0);
  // A deactivated role is none: the settings are text, and there is nothing to leave.
  await expect(link(page, 'Settings')).toBeVisible();
  await openAs(page, olivia, `${address}/settings`);
  await expectSettingsAsText(page);
  await expect(button(page, 'Leave workspace')).toHaveCount(0);
});

test('offers no reviewer control to an organization owner who is a member here', async ({
  page,
}) => {
  const { olivia, organization, workspace, address } = await team();
  await addToWorkspace(organization, workspace, olivia);
  await openAs(page, olivia, `${address}/members`);
  await expect(button(page, 'Deactivate Mia Member')).toBeVisible();
  await expect(rows(page).getByRole('button', { name: /reviewer/ })).toHaveCount(0);
});

test('offers no review to a deactivated member, and takes it away', async ({ page }) => {
  const { wanda, mia, organization, workspace, address } = await team();
  const [anna] = await insertMembers(organization, [{ name: 'Anna' }]);
  if (anna === undefined) throw new Error('No member.');
  await addToWorkspace(organization, workspace, anna);
  await setAccess(organization, anna, 'DEACTIVATED');
  await setReviewer(workspace, mia, true);
  await deactivateInWorkspace(workspace, mia);
  await openAs(page, wanda, `${address}/members`);
  await expect(button(page, 'Revoke reviewer Mia Member')).toBeVisible();
  await expect(button(page, 'Make reviewer Anna')).toHaveCount(0);
  await expect(button(page, 'Deactivate Anna')).toBeVisible();
  await button(page, 'Revoke reviewer Mia Member').click();
  await expect(row(page, 'Mia Member')).not.toContainText('Reviewer ·');
  await expect(button(page, 'Make reviewer Mia Member')).toHaveCount(0);
});

test('says that somebody else was faster', async ({ page }) => {
  const { olivia, wanda, mia, organization, workspace, address } = await team();
  await openAs(page, olivia, `${address}/members`);
  await button(page, 'Deactivate Wanda Lead').click();
  await inDialog(page, 'Deactivate').click();
  await expect(dialog(page).getByRole('alert')).toHaveText(
    'Wanda Lead is the last active owner of Design. The workspace needs another active owner first.',
  );
  await inDialog(page, 'Cancel').click();

  await openAs(page, wanda, `${address}/members`);
  await expect(rows(page)).toHaveCount(2);
  await setReviewer(workspace, mia, true);
  await button(page, 'Make reviewer Mia Member').click();
  await expect(message(page)).toHaveText('Mia Member is already a reviewer.');
  await expect(message(page)).toBeFocused();
  await setReviewer(workspace, mia, false);
  await button(page, 'Revoke reviewer Mia Member').click();
  await expect(message(page)).toHaveText('Mia Member is not a reviewer any more.');
  await setAccess(organization, mia, 'DEACTIVATED');
  await button(page, 'Make reviewer Mia Member').click();
  await expect(message(page)).toHaveText(
    'Mia Member is deactivated, here or in the organization, and cannot become a reviewer now.',
  );
  await expect(row(page, 'Mia Member')).toContainText('Deactivated in the organization');
  await button(page, 'Deactivate Mia Member').click();
  await deactivateInWorkspace(workspace, mia);
  await inDialog(page, 'Deactivate').click();
  await expect(dialog(page).getByRole('alert')).toHaveText('Mia Member is already deactivated.');
});

// The API does it; that its answer is lost is written here.
test('says that the result of a reviewer command is not known', async ({ page }) => {
  const { wanda, workspace, address } = await team();
  await openAs(page, wanda, `${address}/members`);
  await page.route(`**/api/workspaces/${workspace}/members/*/*`, async (route) => {
    await route.fetch();
    await route.abort();
  });
  for (const [verb, text] of [
    ['Make', 'We could not find out whether Mia Member was made a reviewer.'],
    ['Revoke', 'We could not find out whether Mia Member is still a reviewer.'],
  ] as const) {
    await button(page, `${verb} reviewer Mia Member`).click();
    await expect(message(page)).toHaveText(`${text} Check the list before you try again.`);
  }
});

test('leaves the workspace, and shows it nowhere', async ({ page }) => {
  const { olivia, mia, organization, workspace, address } = await team();
  await addToWorkspace(organization, workspace, olivia, 'OWNER');
  const listed = main(page).getByRole('link', { name: 'Design' });
  for (const [person, text] of [
    [mia, 'You lose access to Design.'],
    [olivia, 'Your role in Design ends.'],
  ] as const) {
    // The list of workspaces and the menu of the bar are read before leaving.
    await openAs(page, person, `/organizations/${organization}`);
    await listed.click();
    await page.getByRole('navigation', { name: 'Location' }).getByRole('button').last().click();
    await expect(page.getByRole('menu')).toContainText('All workspaces');
    await page.keyboard.press('Escape');
    await link(page, 'Settings').click();
    await button(page, 'Leave workspace').click();
    await expect(dialog(page)).toContainText(text);
    const list = await holdAnswer(page, `**/api/organizations/${organization}/workspaces`, 'GET');
    await inDialog(page, 'Leave workspace').click();
    await expect(heading(page, 'Acme')).toBeFocused();
    await expect(page).toHaveURL(`${webOrigin()}/organizations/${organization}`);
    await list.arrived;
    // Nothing from before is shown while the list is read.
    await expect(listed).toHaveCount(0);
    await expect(page.getByRole('banner')).not.toContainText('Design');
    await list.release();
    // Only the owner of the organization can still open it.
    await expect(main(page).getByRole('status', { name: 'Loading' })).toHaveCount(0);
    await expect(listed).toHaveCount(person === olivia ? 1 : 0);
  }
  // Without a role there is nothing to leave.
  await openAs(page, olivia, `${address}/settings`);
  await expectSettingsAsText(page);
  await expect(link(page, 'Settings')).toBeVisible();
  await expect(button(page, 'Leave workspace')).toHaveCount(0);
});

test('keeps the only owner in the workspace', async ({ page }) => {
  const { wanda, address } = await team();
  await openAs(page, wanda, `${address}/settings`);
  await button(page, 'Leave workspace').click();
  // An owner of the workspace who is a member of the organization loses access.
  await expect(dialog(page)).toContainText('You lose access to Design.');
  await inDialog(page, 'Leave workspace').click();
  await expect(dialog(page).getByRole('alert')).toHaveText(
    'You are the last active owner of this workspace. It needs another active owner first.',
  );
});

test('sends nothing for somebody else', async ({ page, context }) => {
  const { wanda, address } = await team();
  const other = await verifiedAccount('Person B');
  for (const [path, open, send] of [
    [`${address}/members`, undefined, 'Make reviewer Mia Member'],
    [`${address}/members`, 'Deactivate Mia Member', 'Deactivate'],
    [`${address}/settings`, 'Leave workspace', 'Leave workspace'],
  ] as const) {
    await openAs(page, wanda, path);
    if (open !== undefined) await button(page, open).click();
    const target = open === undefined ? button(page, send) : inDialog(page, send);
    await expect(target).toBeVisible();
    await sessionOf(context, other);
    const requests = await received(async () => {
      await target.click();
      await expect(accountMenu(page)).toHaveAccessibleName('Account menu, PB');
    });
    expect(requests).toContain('GET /me');
    expect(changes(requests)).toEqual([]);
  }
});

test('shows nothing of the list before the API has answered this visit', async ({ page }) => {
  const { wanda, workspace, address } = await team();
  await openAs(page, wanda, `${address}/members`);
  await expect(rows(page)).toHaveCount(2);
  await link(page, 'Overview').click();
  const answer = await holdAnswer(page, `**/api/workspaces/${workspace}/members`, 'GET');
  await link(page, 'Members').click();
  await answer.arrived;
  await expect(main(page).getByRole('status', { name: 'Loading' })).toBeVisible();
  await expect(main(page)).not.toContainText('Mia Member');
  await comeBack(page);
  await answer.release();
  await expect(rows(page)).toHaveCount(2);
});

for (const colorScheme of ['dark', 'light'] as const) {
  test(`is accessible, by keyboard and on a phone: ${colorScheme}`, async ({ page }) => {
    const { wanda, organization, workspace, address } = await team();
    // Without a place to break, with all three buttons.
    const longest = 'W'.repeat(100);
    const [person] = await insertMembers(organization, [{ name: longest }]);
    if (person === undefined) throw new Error('No member.');
    await addToWorkspace(organization, workspace, person);
    await page.emulateMedia({ colorScheme });
    await openAs(page, wanda, `${address}/members`);
    await expect(rows(page)).toHaveCount(3);
    for (const size of [
      { width: 1280, height: 800 },
      { width: 768, height: 800 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(size);
      await expectAccessible(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(size.width);
    }
    await expect(actions(page, longest)).toHaveCount(3);
    for (const target of await actions(page, longest).all()) {
      await expectFingerSize(target);
      await expect(target).toBeInViewport({ ratio: 1 });
    }
    // By keyboard alone.
    await button(page, `Deactivate ${longest}`).focus();
    await page.keyboard.press('Enter');
    await expect(inDialog(page, 'Cancel')).toBeFocused();
    await expectAccessible(page);
    await page.keyboard.press('Escape');
    await expect(button(page, `Deactivate ${longest}`)).toBeFocused();
    await openAs(page, wanda, `${address}/settings`);
    await expect(heading(page, 'Design')).toBeVisible();
    await expectAccessible(page);
  });
}
