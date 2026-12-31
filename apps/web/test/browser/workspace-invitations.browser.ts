// The invitations of a workspace. Nothing is stood in for.
import { randomBytes } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { expectAccessible } from './accessible';
import { accountMenu } from './account-menu';
import { clientAddress, emailedToken, verifiedAccount } from './accounts';
import { sessionOf } from './google-stand-in';
import {
  accept,
  addToOrganization,
  button,
  changes,
  comeBack,
  insertedOrganization,
  insertedWorkspace,
  link,
  main,
  openAs,
  received,
  refuse,
  setAccess,
} from './organizations';
import { team } from './workspace-team';

test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': clientAddress() });
});

const newAddress = () => `invitee-${randomBytes(8).toString('hex')}@workaholyx.invalid`;
const rows = (page: Page) => page.getByRole('list', { name: 'Invitations' }).getByRole('listitem');
const email = (page: Page) => page.getByLabel('Email');
const role = (page: Page) => page.getByLabel('Role');
const send = (page: Page) => button(page, 'Send invitation');
const sent = (page: Page, address: string, as: 'a member' | 'an owner') =>
  main(page).getByText(new RegExp(`^${address} is invited as ${as}\\. `));
const removed = (address: string) =>
  `${address} was removed from this organization. Only an owner of the organization can invite them again.`;

async function sendTo(page: Page, address: string): Promise<void> {
  await email(page).fill(address);
  await send(page).click();
}

test('offers the Owner role only while the workspace is pending', async ({ page }) => {
  const owner = await verifiedAccount('Olivia Owner');
  const organization = await insertedOrganization({ member: owner, name: 'Acme' });
  const pending = await insertedWorkspace(organization, undefined, 'Design');
  await openAs(page, owner, `/workspaces/${pending}/invitations`);
  await expect(main(page)).toContainText(
    'This workspace becomes active when its first owner accepts. Until then you can invite owners only.',
  );
  await expect(role(page).getByRole('option')).toHaveText(['Owner']);
  for (const address of [newAddress(), newAddress()]) {
    await sendTo(page, address);
    await expect(sent(page, address, 'an owner')).toBeVisible();
    await expect(role(page)).toHaveValue('OWNER');
  }
  await expect(rows(page)).toHaveCount(2);
  // In the workspace's own list no row names it.
  await expect(rows(page).first()).not.toContainText('Workspace:');
  await link(page, 'Members').click();
  await expect(main(page)).toContainText('No members yet');

  const active = await insertedWorkspace(organization, owner, 'Research');
  await openAs(page, owner, `/workspaces/${active}/invitations`);
  await expect(role(page).getByRole('option')).toHaveText(['Member', 'Owner']);
  await expect(role(page)).toHaveValue('MEMBER');
  await expect(main(page)).not.toContainText('invite owners only');
});

test('starts at Member again once the workspace has its owner', async ({ page, browser }) => {
  const owner = await verifiedAccount('Olivia Owner');
  const organization = await insertedOrganization({ member: owner, name: 'Acme' });
  const pending = await insertedWorkspace(organization, undefined, 'Design');
  const invitee = await verifiedAccount('Nora Next');
  await openAs(page, owner, `/workspaces/${pending}/invitations`);
  await sendTo(page, invitee.email);
  await expect(sent(page, invitee.email, 'an owner')).toBeVisible();
  const token = await emailedToken(invitee.email, '/accept-invitation');
  expect(await accept(browser, invitee, token)).toBe(200);
  // Typed and not sent, with the focus on the role, when the person comes back to the tab.
  const next = newAddress();
  await email(page).fill(next);
  await role(page).focus();
  await comeBack(page);
  await expect(main(page)).not.toContainText('invite owners only');
  await expect(role(page)).toHaveValue('MEMBER');
  await expect(email(page)).toHaveValue(next);
  await expect(role(page)).toBeFocused();
});

test('reads the workspace again when the list of invitations is refused', async ({ page }) => {
  const { wanda, workspace, address } = await team();
  await openAs(page, wanda, address);
  await expect(link(page, 'Invitations')).toBeVisible();
  await page.route(`**/api/workspaces/${workspace}/invitations`, (route) =>
    refuse(route, 403, 'FORBIDDEN'),
  );
  const reread = page.waitForRequest(`**/api/workspaces/${workspace}`);
  await link(page, 'Invitations').click();
  await reread;
});

test('says who can invite a person who was removed', async ({ page }) => {
  const { olivia, wanda, organization, address } = await team();
  const person = await verifiedAccount('Rita');
  await addToOrganization(organization, person);
  await openAs(page, wanda, `${address}/invitations`);
  await sendTo(page, person.email);
  await expect(sent(page, person.email, 'a member')).toBeVisible();
  await setAccess(organization, person, 'ENDED');
  await button(page, `Resend ${person.email}, Member, Design`).click();
  await expect(main(page).getByRole('alert')).toHaveText(removed(person.email));
  await sendTo(page, person.email);
  await expect(main(page).getByRole('alert')).toHaveText(removed(person.email));
  await openAs(page, olivia, `${address}/invitations`);
  await role(page).selectOption('OWNER');
  await sendTo(page, person.email);
  await expect(sent(page, person.email, 'an owner')).toBeVisible();
});

test('lets the only owner of a workspace invite a second one', async ({ page, browser }) => {
  const { wanda, address } = await team();
  const invitee = await verifiedAccount('Nora Next');
  await openAs(page, wanda, `${address}/invitations`);
  await role(page).selectOption('OWNER');
  await sendTo(page, invitee.email);
  await expect(sent(page, invitee.email, 'an owner')).toBeVisible();
  const token = await emailedToken(invitee.email, '/accept-invitation');
  expect(await accept(browser, invitee, token)).toBe(200);
  await link(page, 'Members').click();
  await expect(
    page.getByRole('list', { name: 'Members' }).getByRole('listitem').filter({ hasText: 'Nora' }),
  ).toContainText('Owner · Active');
});

test('tells a Member that only owners see the invitations', async ({ page }) => {
  const { mia, workspace, address } = await team();
  const requests = await received(async () => {
    await openAs(page, mia, `${address}/invitations`);
    await expect(main(page)).toContainText(
      'Only an owner of the workspace or of the organization can see its invitations.',
    );
  });
  expect(requests).not.toContain(`GET /workspaces/${workspace}/invitations`);
  await expect(link(page, 'Invitations')).toHaveCount(0);
});

test('sends no invitation for somebody else', async ({ page, context }) => {
  const { wanda, address } = await team();
  const other = await verifiedAccount('Person B');
  await openAs(page, wanda, `${address}/invitations`);
  await email(page).fill(newAddress());
  await sessionOf(context, other);
  const requests = await received(async () => {
    await send(page).click();
    await expect(accountMenu(page)).toHaveAccessibleName('Account menu, PB');
  });
  expect(requests).toContain('GET /me');
  expect(changes(requests)).toEqual([]);
});

for (const colorScheme of ['dark', 'light'] as const) {
  test(`is accessible on a phone: ${colorScheme}`, async ({ page }) => {
    const { olivia, organization } = await team();
    const pending = await insertedWorkspace(organization, undefined, 'W'.repeat(100));
    await page.emulateMedia({ colorScheme });
    await openAs(page, olivia, `/workspaces/${pending}/invitations`);
    await sendTo(page, `${'w'.repeat(40)}${randomBytes(8).toString('hex')}@workaholyx.invalid`);
    await expect(rows(page)).toHaveCount(1);
    for (const size of [
      { width: 1280, height: 800 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(size);
      await expectAccessible(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(size.width);
    }
  });
}
