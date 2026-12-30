// The invitations of an organization. Nothing is stood in for, except where a test says so.
import { randomBytes } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { messagesTo } from '../../../api/test/support/mailpit';
import { expectAccessible } from './accessible';
import { accountMenu } from './account-menu';
import { clientAddress, emailedLink, emailedToken, verifiedAccount } from './accounts';
import { expectFingerSize } from './finger-size';
import { sessionOf } from './google-stand-in';
import {
  accept,
  button,
  cancelInvitation,
  changes,
  comeBackAndRead,
  holdAnswer,
  insertedOrganization,
  insertedWorkspace,
  insertMembers,
  invite,
  link,
  LIST,
  main,
  open,
  openAs,
  received,
  refuse,
  setInvitationExpiry,
} from './organizations';

test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': clientAddress() });
});

const newAddress = () => `invitee-${randomBytes(8).toString('hex')}@workaholyx.invalid`;
const rows = (page: Page) => page.getByRole('list', { name: 'Invitations' }).getByRole('listitem');
const row = (page: Page, text: string) => rows(page).filter({ hasText: text });
const email = (page: Page) => page.getByLabel('Email');
const role = (page: Page) => page.getByLabel('Role');
const send = (page: Page) => button(page, 'Send invitation');
const says = (page: Page, text: string | RegExp) => main(page).getByText(text);
/** The message above the list, which takes the focus after a command. */
const listMessage = (page: Page) =>
  page
    .locator('section[aria-labelledby="open-invitations"] > [tabindex="-1"]')
    // A read of the list that failed stands there too, with its "Try again".
    .filter({ hasNot: page.getByRole('button') });

const DAY = 86_400_000;
const invited = (address: string) =>
  new RegExp(
    `^${address} is invited as a member\\. The email is on its way, and its link works until `,
  );
const CANCELLED = (address: string) =>
  `The invitation for ${address} is cancelled. Its link no longer works.`;
const RESENT = (address: string) => new RegExp(`^A new link is on its way to ${address}\\. `);
const HAS_ROLE = (address: string) =>
  `${address} is already a member or an owner of this organization.`;
const GONE = (address: string) =>
  `The invitation for ${address} is no longer open. It was accepted, cancelled, replaced or has expired.`;

/** An organization of a new account, whose session this browser has. */
async function acme(page: Page) {
  const owner = await verifiedAccount('Olivia Owner');
  const id = await insertedOrganization({ member: owner, name: 'Acme' });
  await sessionOf(page.context(), owner);
  return {
    owner,
    id,
    path: `/organizations/${id}/invitations`,
    url: `${LIST}/${id}/invitations`,
    scope: `/organizations/${id}` as const,
  };
}

async function show(page: Page, path: string): Promise<void> {
  await open(page, path);
  await expect(accountMenu(page)).toBeVisible();
}

async function sendTo(page: Page, address: string): Promise<void> {
  await email(page).fill(address);
  await send(page).click();
}

test.describe('inviting', () => {
  test('invites a member and an owner', async ({ page }) => {
    const { path } = await acme(page);
    const [first, second] = [newAddress(), newAddress()];
    await show(page, path);
    await expect(says(page, 'No open invitations')).toBeVisible();
    await sendTo(page, first);
    await expect(says(page, invited(first))).toBeVisible();
    await expect(row(page, first)).toContainText(/Member · Expires \d/);
    await expect(says(page, invited(first))).toContainText(
      await row(page, first).locator('time').innerText(),
    );
    const expiry = await row(page, first).locator('time').getAttribute('datetime');
    const left = Date.parse(expiry ?? '') - Date.now();
    expect(left).toBeGreaterThan(6 * DAY);
    expect(left).toBeLessThan(7 * DAY + 60_000);

    await role(page).selectOption('OWNER');
    await sendTo(page, second);
    await expect(says(page, new RegExp(`^${second} is invited as an owner\\.`))).toBeVisible();
    await expect(row(page, second)).toContainText(/Owner · Expires \d/);

    for (const [address, as] of [
      [first, 'a member'],
      [second, 'an owner'],
    ] as const) {
      await emailedLink(address, '/accept-invitation');
      expect((await messagesTo(address))[0]?.text).toContain(`on Workaholyx as ${as}.`);
    }
  });

  test('starts at Member again after an invitation', async ({ page }) => {
    const { path } = await acme(page);
    const address = newAddress();
    await show(page, path);
    await expect(role(page)).toHaveValue('MEMBER');
    await role(page).selectOption('OWNER');
    await sendTo(page, address);
    await expect(row(page, address)).toContainText('Owner');
    await expect(email(page)).toHaveValue('');
    await expect(role(page)).toHaveValue('MEMBER');
  });

  test('says that the invitation exists and no email was sent', async ({ page }) => {
    const { path } = await acme(page);
    const [address, other] = [newAddress(), newAddress()];
    await show(page, path);
    await sendTo(page, address);
    await expect(says(page, invited(address))).toBeVisible();
    await sendTo(page, address);
    await expect(
      says(
        page,
        `${address} already has an open invitation as a member, so no new email was sent. Resend in the list below sends a new link.`,
      ),
    ).toBeVisible();
    await expect(rows(page)).toHaveCount(1);
    await expect(email(page)).toHaveValue('');
    // Another email goes out after both: a second one for the first address would be there too.
    await emailedLink(address, '/accept-invitation');
    await sendTo(page, other);
    await emailedLink(other, '/accept-invitation');
    expect(await messagesTo(address)).toHaveLength(1);
  });

  test('says that the person has the role already', async ({ page }) => {
    const { id, path, scope } = await acme(page);
    const [member, late] = [newAddress(), newAddress()];
    await insertMembers(id, [{ name: 'Anna', email: member }]);
    await invite(page.context(), scope, late);
    // The person became a member after the invitation was sent.
    await insertMembers(id, [{ name: 'Ben', email: late }]);
    await show(page, path);
    await sendTo(page, member);
    await expect(main(page).getByRole('alert')).toHaveText(HAS_ROLE(member));
    await expect(email(page)).toHaveValue(member);
    await button(page, `Resend ${late}, Member`).click();
    await expect(listMessage(page)).toHaveText(HAS_ROLE(late));
    await expect(listMessage(page)).toBeFocused();
  });

  test('says how long to wait after too many invitations', async ({ page }) => {
    const { path, scope } = await acme(page);
    // The limit of one account in an hour, for issue and resend together.
    const first = newAddress();
    await invite(page.context(), scope, first);
    for (let sent = 1; sent < 30; sent += 1) await invite(page.context(), scope, newAddress());
    await show(page, path);
    const wait = /^Too many invitations in a short time\. Try again in \d+ minutes\.$/;
    await sendTo(page, newAddress());
    await expect(main(page).getByRole('alert')).toHaveText(wait);
    await button(page, `Resend ${first}, Member`).click();
    await expect(listMessage(page)).toHaveText(wait);
  });

  test('sends nothing for an address that is not valid', async ({ page }) => {
    const { path } = await acme(page);
    await show(page, path);
    const requests = await received(async () => {
      await sendTo(page, 'not-an-address');
      await expect(email(page)).toHaveAttribute('aria-invalid', 'true');
      await expect(email(page)).toHaveAccessibleDescription('Enter a valid email address.');
      await expect(email(page)).toBeFocused();
    });
    expect(changes(requests)).toEqual([]);
  });

  test('keeps what is typed while an invitation is sent', async ({ page }) => {
    const { path, url } = await acme(page);
    const [address, next] = [newAddress(), newAddress()];
    await show(page, path);
    const answer = await holdAnswer(page, url, 'POST');
    await sendTo(page, address);
    await answer.arrived;
    await email(page).fill(next);
    await role(page).selectOption('OWNER');
    await answer.release();
    await expect(says(page, invited(address))).toBeVisible();
    await expect(email(page)).toHaveValue(next);
    await expect(role(page)).toHaveValue('OWNER');
  });

  // The API does it; that its answer is lost, or a 500, is written here.
  test('says that the result is not known', async ({ page }) => {
    const { path, url } = await acme(page);
    const address = newAddress();
    await show(page, path);
    await page.route(url, async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      await route.fetch();
      await route.abort();
    });
    await sendTo(page, address);
    await expect(main(page).getByRole('alert')).toHaveText(
      `We could not find out whether the invitation to ${address} was sent. It may be on its way. Check the list before you try again.`,
    );
    await expect(row(page, address)).toBeVisible();
    await expect(email(page)).toHaveValue(address);

    await page.route(`${url}/*/cancel`, async (route) => {
      await route.fetch();
      await refuse(route, 500, 'INTERNAL_ERROR');
    });
    await button(page, `Cancel ${address}, Member`).click();
    await expect(listMessage(page)).toHaveText(
      `We could not find out whether the invitation for ${address} was cancelled. Check the list before you try again.`,
    );
    await expect(rows(page)).toHaveCount(0);
  });

  test('sends no invitation for somebody else', async ({ page }) => {
    const { path } = await acme(page);
    const other = await verifiedAccount('Person B');
    await show(page, path);
    await email(page).fill(newAddress());
    await sessionOf(page.context(), other);
    const requests = await received(async () => {
      await send(page).click();
      await expect(accountMenu(page)).toHaveAccessibleName('Account menu, PB');
    });
    expect(requests).toContain('GET /me');
    expect(changes(requests)).toEqual([]);
  });
});

test.describe('resending and cancelling', () => {
  test('replaces an invitation', async ({ page, browser }) => {
    const { id, path, url, scope } = await acme(page);
    const invitee = await verifiedAccount();
    await invite(page.context(), scope, invitee.email);
    // The new expiry then differs from the old one by days.
    await setInvitationExpiry(id, invitee.email, new Date(Date.now() + DAY));
    const old = await emailedToken(invitee.email, '/accept-invitation');
    await show(page, path);
    const expiry = row(page, invitee.email).locator('time');
    const before = (await expiry.getAttribute('datetime')) ?? '';
    // No read says it from here on: the row shows what the answer said.
    await page.route(url, (route) => refuse(route, 429, 'RATE_LIMITED'));
    await button(page, `Resend ${invitee.email}, Member`).click();
    await expect(listMessage(page)).toHaveText(RESENT(invitee.email));
    await expect(listMessage(page)).toBeFocused();
    await expect(expiry).not.toHaveAttribute('datetime', before);
    await expect(listMessage(page)).toContainText(await expiry.innerText());
    // Never compared in the open: a failure would print the tokens.
    await expect
      .poll(async () => (await emailedToken(invitee.email, '/accept-invitation')) !== old, {
        timeout: 15_000,
      })
      .toBe(true);
    const fresh = await emailedToken(invitee.email, '/accept-invitation');
    expect(await accept(browser, invitee, old)).toBe(400);
    expect(await accept(browser, invitee, fresh)).toBe(200);
  });

  test('cancels an invitation', async ({ page, browser }) => {
    const { path, url, scope } = await acme(page);
    const invitee = await verifiedAccount();
    await invite(page.context(), scope, invitee.email);
    const token = await emailedToken(invitee.email, '/accept-invitation');
    await show(page, path);
    await expect(rows(page)).toHaveCount(1);
    await page.route(url, (route) => refuse(route, 429, 'RATE_LIMITED'));
    await button(page, `Cancel ${invitee.email}, Member`).click();
    await expect(listMessage(page)).toHaveText(CANCELLED(invitee.email));
    await expect(listMessage(page)).toBeFocused();
    await expect(rows(page)).toHaveCount(0);
    expect(await accept(browser, invitee, token)).toBe(400);
  });

  test('resends and cancels an invitation of a workspace', async ({ page }) => {
    const { owner, id, path } = await acme(page);
    const address = newAddress();
    const workspace = await insertedWorkspace(id, owner, 'Finance');
    await invite(page.context(), `/workspaces/${workspace}`, address);
    await show(page, path);
    await expect(row(page, address)).toContainText('Workspace: Finance');
    // Written here: the API refuses so once the person holds the role in the workspace.
    const resend = `**/api/workspaces/${workspace}/invitations/*/resend`;
    await page.route(resend, (route) => refuse(route, 409, 'ALREADY_HAS_ROLE'));
    await button(page, `Resend ${address}, Member, Finance`).click();
    await expect(listMessage(page)).toHaveText(
      `${address} is already a member or an owner of Finance.`,
    );
    await page.unroute(resend);
    const requests = await received(async () => {
      await button(page, `Resend ${address}, Member, Finance`).click();
      await expect(listMessage(page)).toHaveText(RESENT(address));
      await button(page, `Cancel ${address}, Member, Finance`).click();
      await expect(listMessage(page)).toHaveText(CANCELLED(address));
      await expect(rows(page)).toHaveCount(0);
    });
    const base = `POST /workspaces/${workspace}/invitations`;
    expect(changes(requests)).toEqual([
      expect.stringMatching(new RegExp(`^${base}/.+/resend$`)),
      expect.stringMatching(new RegExp(`^${base}/.+/cancel$`)),
    ]);
  });

  for (const [how, action] of [
    ['accepted', 'Resend'],
    ['cancelled', 'Cancel'],
    ['expired', 'Resend'],
  ] as const) {
    test(`says that an invitation is no longer open: ${how}`, async ({ page, browser }) => {
      const { id, path, scope } = await acme(page);
      const invitee = await verifiedAccount();
      const invitation = await invite(page.context(), scope, invitee.email);
      await show(page, path);
      await expect(rows(page)).toHaveCount(1);
      if (how === 'accepted') {
        const token = await emailedToken(invitee.email, '/accept-invitation');
        expect(await accept(browser, invitee, token)).toBe(200);
      } else if (how === 'cancelled') {
        await cancelInvitation(page.context(), scope, invitation);
      } else {
        await setInvitationExpiry(id, invitee.email, new Date(Date.now() - DAY));
      }
      await button(page, `${action} ${invitee.email}, Member`).click();
      await expect(listMessage(page)).toHaveText(GONE(invitee.email));
      await expect(listMessage(page)).toBeFocused();
      await expect(rows(page)).toHaveCount(0);
    });
  }

  test('runs one command for a double click', async ({ page }) => {
    const { path, scope } = await acme(page);
    const [first, second] = [newAddress(), newAddress()];
    await invite(page.context(), scope, first);
    await invite(page.context(), scope, second);
    await show(page, path);
    await expect(rows(page)).toHaveCount(2);
    const requests = await received(async () => {
      await button(page, `Cancel ${first}, Member`).click();
      await expect(rows(page)).toHaveCount(1);
      // The second click of a double click, where it can land: on a button of another row.
      await button(page, `Cancel ${second}, Member`).hover();
      await page.mouse.down({ clickCount: 2 });
      await page.mouse.up({ clickCount: 2 });
      await button(page, `Resend ${second}, Member`).click();
      await expect(listMessage(page)).toHaveText(RESENT(second));
    });
    expect(changes(requests).map((request) => request.split('/').at(-1))).toEqual([
      'cancel',
      'resend',
    ]);
  });
});

test.describe('commands that meet', () => {
  test('sends one command of the list at a time', async ({ page }) => {
    const { path, url, scope } = await acme(page);
    const [first, second] = [newAddress(), newAddress()];
    await invite(page.context(), scope, first);
    await invite(page.context(), scope, second);
    await show(page, path);
    await expect(rows(page)).toHaveCount(2);
    const requests = await received(async () => {
      const answer = await holdAnswer(page, `${url}/*/resend`, 'POST');
      await button(page, `Resend ${first}, Member`).click();
      await answer.arrived;
      await button(page, `Cancel ${first}, Member`).click();
      await button(page, `Cancel ${second}, Member`).click();
      await answer.release();
      await expect(listMessage(page)).toHaveText(RESENT(first));
      await expect(rows(page)).toHaveCount(2);
      await button(page, `Cancel ${second}, Member`).click();
      await expect(listMessage(page)).toHaveText(CANCELLED(second));
    });
    expect(changes(requests).map((request) => request.split('/').at(-1))).toEqual([
      'resend',
      'cancel',
    ]);
  });

  test('takes away what the form said when the list is asked, and the other way', async ({
    page,
  }) => {
    const { id, path, scope } = await acme(page);
    const [address, member, other] = [newAddress(), newAddress(), newAddress()];
    await insertMembers(id, [{ name: 'Anna', email: member }]);
    await invite(page.context(), scope, other);
    await show(page, path);
    await sendTo(page, address);
    await expect(says(page, invited(address))).toBeVisible();
    await button(page, `Cancel ${address}, Member`).click();
    await expect(listMessage(page)).toHaveText(CANCELLED(address));
    await expect(says(page, invited(address))).toHaveCount(0);

    await sendTo(page, address);
    await expect(says(page, invited(address))).toBeVisible();
    await expect(listMessage(page)).toHaveCount(0);

    await sendTo(page, member);
    await expect(main(page).getByRole('alert')).toHaveText(HAS_ROLE(member));
    await button(page, `Cancel ${other}, Member`).click();
    await expect(listMessage(page)).toHaveText(CANCELLED(other));
    await expect(main(page).getByRole('alert')).toHaveCount(0);
  });

  test('still says why an invitation on its way was refused', async ({ page }) => {
    const { id, path, url, scope } = await acme(page);
    const [member, other] = [newAddress(), newAddress()];
    await insertMembers(id, [{ name: 'Anna', email: member }]);
    await invite(page.context(), scope, other);
    await show(page, path);
    const answer = await holdAnswer(page, url, 'POST');
    await sendTo(page, member);
    await answer.arrived;
    await button(page, `Cancel ${other}, Member`).click();
    await expect(listMessage(page)).toHaveText(CANCELLED(other));
    await answer.release();
    await expect(main(page).getByRole('alert')).toHaveText(HAS_ROLE(member));
  });

  test('says why with the focus on the row, where Safari leaves it', async ({ page }) => {
    const { path, url, scope } = await acme(page);
    const address = newAddress();
    const invitation = await invite(page.context(), scope, address);
    await show(page, path);
    await expect(rows(page)).toHaveCount(1);
    await cancelInvitation(page.context(), scope, invitation);
    const answer = await holdAnswer(page, `${url}/*/resend`, 'POST');
    await button(page, `Resend ${address}, Member`).click();
    await answer.arrived;
    await row(page, address).focus();
    await answer.release();
    await expect(listMessage(page)).toHaveText(GONE(address));
    await expect(listMessage(page)).toBeFocused();
  });

  test('leaves the focus on another row when a command succeeds', async ({ page }) => {
    const { path, url, scope } = await acme(page);
    const [address, other] = [newAddress(), newAddress()];
    await invite(page.context(), scope, address);
    await invite(page.context(), scope, other);
    await show(page, path);
    await expect(rows(page)).toHaveCount(2);
    const answer = await holdAnswer(page, `${url}/*/resend`, 'POST');
    await button(page, `Resend ${address}, Member`).click();
    await answer.arrived;
    await button(page, `Resend ${other}, Member`).focus();
    await answer.release();
    await expect(listMessage(page)).toContainText(`A new link is on its way to ${address}.`);
    await expect(button(page, `Resend ${other}, Member`)).toBeFocused();
  });

  test('says why after a click that was ignored', async ({ page }) => {
    const { path, url, scope } = await acme(page);
    const addresses = Array.from({ length: 14 }, newAddress);
    const ids: string[] = [];
    for (const address of addresses) ids.push(await invite(page.context(), scope, address));
    await page.setViewportSize({ width: 390, height: 844 });
    await show(page, path);
    await expect(rows(page)).toHaveCount(14);
    // The newest is last or first: whichever is at the top is resent, the one at the bottom clicked.
    const first = (await rows(page).first().textContent()) ?? '';
    const top = addresses.findIndex((address) => first.includes(address));
    const bottom = addresses[top === 0 ? 13 : 0] ?? '';
    await cancelInvitation(page.context(), scope, ids[top] ?? '');
    const answer = await holdAnswer(page, `${url}/*/resend`, 'POST');
    await button(page, `Resend ${addresses[top] ?? ''}, Member`).click();
    await answer.arrived;
    await button(page, `Cancel ${bottom}, Member`).click();
    await answer.release();
    await expect(listMessage(page)).toBeFocused();
    await expect(listMessage(page)).toBeInViewport();
  });

  test('leaves the focus where the person has gone since', async ({ page }) => {
    const { path, url, scope } = await acme(page);
    const address = newAddress();
    await invite(page.context(), scope, address);
    await show(page, path);
    const answer = await holdAnswer(page, `${url}/*/resend`, 'POST');
    await button(page, `Resend ${address}, Member`).click();
    await answer.arrived;
    await email(page).click();
    await answer.release();
    await expect(listMessage(page)).toHaveText(RESENT(address));
    await expect(email(page)).toBeFocused();
  });

  test('keeps the success message after a second Enter', async ({ page }) => {
    const { path } = await acme(page);
    const address = newAddress();
    await show(page, path);
    await email(page).fill(address);
    await email(page).press('Enter');
    await expect(says(page, invited(address))).toBeVisible();
    // The field is empty by now.
    await email(page).press('Enter');
    await expect(email(page)).toHaveAttribute('aria-invalid', 'true');
    await expect(says(page, invited(address))).toBeVisible();
  });

  test('drops the last success when the next result is not known', async ({ page }) => {
    const { path, url } = await acme(page);
    const [sent, lost] = [newAddress(), newAddress()];
    await show(page, path);
    await sendTo(page, sent);
    await expect(says(page, invited(sent))).toBeVisible();
    await page.route(url, async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      await route.abort();
    });
    await sendTo(page, lost);
    await expect(main(page).getByRole('alert')).toContainText(lost);
    await expect(says(page, invited(sent))).toHaveCount(0);
  });
});

test.describe('who may see them', () => {
  test('tells a Member that only owners see the invitations', async ({ page }) => {
    const member = await verifiedAccount();
    const id = await insertedOrganization({ member, name: 'Acme', role: 'MEMBER' });
    const requests = await received(async () => {
      await openAs(page, member, `/organizations/${id}`);
      await expect(link(page, 'Settings')).toBeVisible();
      await expect(link(page, 'Invitations')).toHaveCount(0);
      await open(page, `/organizations/${id}/invitations`);
      await expect(
        says(page, 'Only an owner of the organization can see its invitations.'),
      ).toBeVisible();
    });
    expect(requests).toContain(`GET /organizations/${id}`);
    expect(requests).not.toContain(`GET /organizations/${id}/invitations`);
  });

  // The API refuses only somebody it also refuses the organization, so the refusals are written.
  for (const [status, code] of [
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
  ] as const) {
    test(`takes the addresses away when the list is refused: ${code}`, async ({ page }) => {
      const { id, path, url, scope } = await acme(page);
      const [address, typed] = [newAddress(), newAddress()];
      await invite(page.context(), scope, typed);
      await show(page, path);
      await sendTo(page, address);
      await expect(says(page, invited(address))).toBeVisible();
      await button(page, `Resend ${typed}, Member`).click();
      await expect(listMessage(page)).toHaveText(RESENT(typed));
      // The page stays, because the organization itself cannot be read either.
      await page.route(`${LIST}/${id}`, (route) => refuse(route, 429, 'RATE_LIMITED'));
      await page.route(url, (route) => refuse(route, status, code));
      await comeBackAndRead(page, url);
      await expect(rows(page)).toHaveCount(0);
      await expect(main(page)).not.toContainText('@workaholyx.invalid');
      await page.unroute(url);
      await page.unroute(`${LIST}/${id}`);
      await main(page).getByRole('button', { name: 'Try again' }).last().click();
      await expect(rows(page)).toHaveCount(2);
      await expect(listMessage(page)).toHaveCount(0);
      await expect(says(page, invited(address))).toHaveCount(0);
    });
  }

  test('says nothing about an invitation answered after the list is refused', async ({ page }) => {
    const { id, path, url, scope } = await acme(page);
    const address = newAddress();
    await invite(page.context(), scope, address);
    await show(page, path);
    const answer = await holdAnswer(page, `${url}/*/resend`, 'POST');
    await button(page, `Resend ${address}, Member`).click();
    await answer.arrived;
    await page.route(`${LIST}/${id}`, (route) => refuse(route, 429, 'RATE_LIMITED'));
    await page.route(url, (route) => refuse(route, 403, 'FORBIDDEN'));
    await comeBackAndRead(page, url);
    await expect(rows(page)).toHaveCount(0);
    await page.route(url, (route) => refuse(route, 429, 'RATE_LIMITED'));
    const again = page.waitForResponse(url);
    await answer.release();
    await (await again).finished();
    await expect(
      main(page)
        .getByRole('alert')
        .filter({ hasText: /Too many/ }),
    ).not.toHaveCount(0);
    await expect(main(page)).not.toContainText('@workaholyx.invalid');
  });

  test('reads the organization again when the list is refused', async ({ page }) => {
    const { id, url } = await acme(page);
    await show(page, `/organizations/${id}`);
    await expect(link(page, 'Invitations')).toBeVisible();
    await page.route(url, (route) => refuse(route, 403, 'FORBIDDEN'));
    // Opening a section reads only what the section shows.
    const reread = page.waitForRequest(`${LIST}/${id}`);
    await link(page, 'Invitations').click();
    await reread;
  });

  test('shows no address before the API has answered this visit', async ({ page }) => {
    const { path, url, scope } = await acme(page);
    const address = newAddress();
    await invite(page.context(), scope, address);
    await show(page, path);
    await expect(rows(page)).toHaveCount(1);
    await link(page, 'Overview').click();
    await expect(rows(page)).toHaveCount(0);
    const answer = await holdAnswer(page, url, 'GET');
    await link(page, 'Invitations').click();
    await answer.arrived;
    await expect(main(page).getByRole('status', { name: 'Loading' })).toBeVisible();
    await expect(main(page)).not.toContainText('@workaholyx.invalid');
    await answer.release();
    await expect(rows(page)).toHaveCount(1);
  });
});

for (const colorScheme of ['dark', 'light'] as const) {
  test(`is accessible, by keyboard and on a phone: ${colorScheme}`, async ({ page }) => {
    const { owner, id, path } = await acme(page);
    // Without a place to break.
    const longest = 'W'.repeat(100);
    const longAddress = () =>
      `${'w'.repeat(40)}${randomBytes(8).toString('hex')}@workaholyx.invalid`;
    const address = longAddress();
    const workspace = await insertedWorkspace(id, owner, longest);
    await invite(page.context(), `/workspaces/${workspace}`, address);
    await page.emulateMedia({ colorScheme });
    const phone = { width: 390, height: 844 };
    const check = async () => {
      for (const size of [{ width: 1280, height: 800 }, phone]) {
        await page.setViewportSize(size);
        await expectAccessible(page);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(size.width);
      }
    };
    const tabTo = async (target: ReturnType<typeof email>) => {
      while (!(await target.evaluate((element) => element === document.activeElement))) {
        await page.keyboard.press('Tab');
      }
    };
    await show(page, path);
    await expect(rows(page)).toHaveCount(1);
    await check();
    const which = `${address}, Member, ${longest}`;
    for (const target of [
      email(page),
      role(page),
      send(page),
      link(page, 'Invitations'),
      button(page, `Resend ${which}`),
      button(page, `Cancel ${which}`),
    ]) {
      await expectFingerSize(target);
    }
    await tabTo(email(page));
    await page.keyboard.type(longAddress());
    await page.keyboard.press('Tab');
    await expect(role(page)).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(send(page)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(rows(page)).toHaveCount(2);
    await check();
    await tabTo(button(page, `Cancel ${which}`));
    await page.keyboard.press('Enter');
    await expect(listMessage(page)).toBeFocused();
    await check();
  });
}
