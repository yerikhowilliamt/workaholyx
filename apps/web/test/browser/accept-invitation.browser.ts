// Accepting an invitation from the link of the real email, and the invitations that wait on the
// home page. Nothing is stood in for, except where a test says so. What every emailed link has in
// common is tested in verify-email.browser.ts.
import { randomBytes } from 'node:crypto';
import {
  type Browser,
  type BrowserContext,
  expect,
  type Page,
  type Request,
  test,
} from '@playwright/test';
import { CLIENT_VERSION, CLIENT_VERSION_HEADER } from '@workaholyx/contracts';
import { expectAccessible } from './accessible';
import { accountMenu } from './account-menu';
import {
  type Account,
  clientAddress,
  emailedLink,
  registeredAccount,
  tokenOf,
  verifiedAccount,
} from './accounts';
import { expectFingerSize } from './finger-size';
import { sessionOf } from './google-stand-in';
import {
  accept,
  addToOrganization,
  button,
  cancelInvitation,
  comeBack,
  heading,
  holdAnswer,
  insertedOrganization,
  insertedWorkspace,
  type InvitationScope,
  invite,
  link,
  main,
  open,
  openAs,
  setAccess,
  setInvitationExpiry,
} from './organizations';
import { printed, webOrigin } from './stack';

const PATH = '/accept-invitation';
const ACCEPT = '**/api/invitations/accept';
const MINE = '**/api/me/invitations';
const TITLE = 'Accept your invitation';
const NO_LINK = 'This link does not work';
const NO_LINK_TEXT =
  'Open the link in the email again first. If this page comes back, look on your home page: you may have joined already. If not, ask the person who invited you for a new invitation.';
const UNSURE =
  'The answer to a request with this link did not arrive, so the invitation may have been accepted already. Trying again is safe: either it is accepted then, or this page says that the link does not work. In that case, look for the organization and its workspaces from the home page.';
const SIGNED_OUT =
  'Sign in or create an account with the email address this invitation was sent to. Then open the link in the email again.';
const MISMATCH =
  'This invitation was sent to another email address. Sign in with the invited address, then open the link in the email again.';
/** Of the right form, and in no email. */
const UNKNOWN = 'A'.repeat(43);

const acceptButton = (page: Page) => button(page, 'Accept invitation');
const alert = (page: Page) => main(page).getByRole('alert');
const unsure = (page: Page) => main(page).getByRole('status').filter({ hasText: 'did not arrive' });
const waiting = (page: Page) => page.getByRole('region', { name: 'Your invitations' });
const rows = (page: Page) => waiting(page).getByRole('listitem');
const newAddress = () => `invitee-${randomBytes(8).toString('hex')}@workaholyx.invalid`;
const emailedInvitation = (email: string) => emailedLink(email, PATH);

test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': clientAddress() });
});

const others: BrowserContext[] = [];
test.afterEach(async () => {
  for (const context of others.splice(0)) await context.close();
});

/** Another person, signed in in a browser of their own. */
async function browserOf(browser: Browser, account: Account): Promise<BrowserContext> {
  const context = await browser.newContext({
    extraHTTPHeaders: { 'X-Forwarded-For': clientAddress() },
  });
  others.push(context);
  await sessionOf(context, account);
  return context;
}

/** "Acme" with its owner Olivia, who invites from a browser of her own. */
async function acme(browser: Browser, name = 'Acme') {
  const olivia = await verifiedAccount('Olivia Owner');
  const id = await insertedOrganization({ member: olivia, name });
  const scope: InvitationScope = `/organizations/${id}`;
  return { olivia, id, scope, inviter: await browserOf(browser, olivia) };
}

/** Counts the acceptances that leave the page. */
function acceptances(page: Page): () => number {
  let requests = 0;
  page.on('request', (request) => {
    if (request.url().endsWith('/api/invitations/accept')) requests += 1;
  });
  return () => requests;
}

/** One more full round to the API, so that whatever was to come has had its time. */
async function anotherRound(page: Page): Promise<void> {
  const me = page.waitForResponse('**/api/me');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await (await me).finished();
}

/** Opens the link as this person, whose session is new. */
async function openLinkAs(page: Page, account: Account, url: string): Promise<void> {
  await sessionOf(page.context(), account);
  // The same address with another fragment would load nothing.
  await page.goto('about:blank');
  await page.goto(url);
  await expect(acceptButton(page)).toBeVisible();
}

test('keeps the token out of everything but the acceptance', async ({ page, browser }) => {
  const { scope, inviter } = await acme(browser);
  const person = await verifiedAccount();
  await invite(inviter, scope, person.email);
  const emailed = await emailedInvitation(person.email);
  const token = tokenOf(emailed);
  expect(token).toHaveLength(43);

  const requests: Request[] = [];
  page.on('request', (request) => requests.push(request));
  const console: string[] = [];
  page.on('console', (message) => console.push(message.text()));
  // The address at the moment the app sends each of its requests, over every load.
  const addresses: string[] = [];
  await page.exposeFunction('reportAddress', (address: string) => addresses.push(address));
  await page.addInitScript(() => {
    const send = window.fetch.bind(window);
    window.fetch = (...request) => {
      (window as unknown as { reportAddress(address: string): void }).reportAddress(location.href);
      return send(...request);
    };
  });
  const kept: string[] = [];
  const keep = async () => {
    kept.push(
      page.url(),
      await page.evaluate(() =>
        JSON.stringify([
          Object.entries(localStorage),
          Object.entries(sessionStorage),
          document.cookie,
          history.state,
          document.documentElement.outerHTML,
        ]),
      ),
    );
  };

  await page.goto(emailed);
  await expect(main(page)).toContainText(SIGNED_OUT);
  expect(page.url()).toBe(`${webOrigin()}${PATH}`);
  await keep();
  // The way to the sign-in names no way back, which would lead to a page without the token.
  await link(page, 'Sign in').click();
  await expect(heading(page, 'Sign in')).toBeVisible();
  expect(page.url()).toBe(`${webOrigin()}/sign-in`);
  await keep();
  await page.goBack();
  await expect(heading(page, NO_LINK)).toBeVisible();
  await keep();

  await openLinkAs(page, person, emailed);
  await keep();
  await acceptButton(page).click();
  await expect(heading(page, 'Acme')).toBeFocused();
  await keep();

  expect(addresses.length).toBeGreaterThan(3);
  const sent = await Promise.all(
    requests.map(async (request) => JSON.stringify([request.url(), await request.allHeaders()])),
  );
  const places = { addresses, sent, kept, console, printed: [printed()] };
  for (const [place, texts] of Object.entries(places)) {
    // Not toContain, which would print the token.
    expect(
      texts.some((text) => text.includes(token)),
      `the token is in: ${place}`,
    ).toBe(false);
  }
  const holding = requests.filter((request) => request.postData()?.includes(token));
  expect(
    holding.map((request) => `${request.method()} ${new URL(request.url()).pathname}`),
  ).toEqual(['POST /api/invitations/accept']);
});

test('sends nothing until the click, and then once', async ({ page, browser }) => {
  const { scope, inviter } = await acme(browser);
  const person = await verifiedAccount();
  await invite(inviter, scope, person.email);
  const sent = acceptances(page);
  await openLinkAs(page, person, await emailedInvitation(person.email));
  await expect(heading(page, TITLE)).toBeFocused();
  await expect(main(page)).toContainText(`You are signed in as ${person.email}.`);
  await anotherRound(page);
  expect(sent()).toBe(0);

  const answer = await holdAnswer(page, ACCEPT, 'POST');
  await acceptButton(page).dblclick();
  await answer.arrived;
  await expect(acceptButton(page)).toHaveAttribute('aria-busy', 'true');
  await acceptButton(page).press('Enter');
  await answer.release();
  await expect(heading(page, 'Acme')).toBeVisible();
  expect(sent()).toBe(1);
});

test('sends nothing for somebody else, and the link stays good', async ({ page, browser }) => {
  const { scope, inviter } = await acme(browser);
  const [person, other] = [await verifiedAccount(), await verifiedAccount()];
  await invite(inviter, scope, person.email);
  const sent = acceptances(page);
  await openLinkAs(page, person, await emailedInvitation(person.email));
  // Another tab has signed somebody else in, and its message has not arrived.
  await sessionOf(page.context(), other);
  await acceptButton(page).click();
  await expect(main(page)).toContainText(`You are signed in as ${other.email}.`);
  await expect(main(page)).not.toContainText(person.email);
  await anotherRound(page);
  expect(sent()).toBe(0);
  await expect(unsure(page)).toHaveCount(0);
  await expect(alert(page)).toHaveCount(0);

  await sessionOf(page.context(), person);
  await anotherRound(page);
  await expect(main(page)).toContainText(`You are signed in as ${person.email}.`);
  await acceptButton(page).click();
  await expect(heading(page, 'Acme')).toBeVisible();
});

// The account is checked between the click and the acceptance, and the link can go in between.
for (const gone of ['another link', 'another page'] as const) {
  test(`accepts nothing once the page holds the link no more: ${gone}`, async ({
    page,
    browser,
  }) => {
    const { scope, inviter } = await acme(browser);
    const person = await verifiedAccount();
    await invite(inviter, scope, person.email);
    const sent = acceptances(page);
    await openLinkAs(page, person, await emailedInvitation(person.email));
    const check = await holdAnswer(page, '**/api/me', 'GET');
    await acceptButton(page).click();
    await check.arrived;
    if (gone === 'another link') {
      // The load for the second link takes longer than the check.
      const document = Promise.withResolvers<undefined>();
      const asked = Promise.withResolvers<undefined>();
      await page.route(`${webOrigin()}${PATH}`, async (route) => {
        asked.resolve(undefined);
        await document.promise;
        await route.continue();
      });
      await page.evaluate((token) => {
        location.hash = `#token=${token}`;
      }, UNKNOWN);
      await asked.promise;
      await check.release();
      // The first page goes on until the load is answered. It takes no questions meanwhile, so its
      // click is given time instead: the order of the events does not depend on it.
      await page.waitForTimeout(1000);
      expect(sent()).toBe(0);
      document.resolve(undefined);
      await expect(acceptButton(page)).toBeVisible();
      await expect(unsure(page)).toHaveCount(0);
      await expect(alert(page)).toHaveCount(0);
    } else {
      await page.evaluate(() => {
        (window as unknown as { next: { router: { push(path: string): void } } }).next.router.push(
          '/settings',
        );
      });
      await expect(heading(page, 'Settings')).toBeVisible();
      await check.release();
      await anotherRound(page);
      await expect(heading(page, 'Settings')).toBeVisible();
    }
    expect(sent()).toBe(0);
    await open(page, '/');
    await expect(rows(page)).toHaveCount(1);
  });
}

test('leaves the person where they went', async ({ page, browser }) => {
  const { scope, inviter } = await acme(browser);
  const person = await verifiedAccount();
  await invite(inviter, scope, person.email);
  await openLinkAs(page, person, await emailedInvitation(person.email));
  const answer = await holdAnswer(page, ACCEPT, 'POST');
  await acceptButton(page).click();
  await answer.arrived;
  await page.evaluate(() => {
    (window as unknown as { next: { router: { push(path: string): void } } }).next.router.push(
      '/settings',
    );
  });
  await expect(heading(page, 'Settings')).toBeVisible();
  await answer.release();
  await anotherRound(page);
  await expect(heading(page, 'Settings')).toBeVisible();
  expect(page.url()).toBe(`${webOrigin()}/settings`);
  await open(page, '/');
  await expect(link(page, 'Acme')).toBeVisible();
});

test('lets a person without an account accept', async ({ page, browser }) => {
  const { id, inviter, olivia } = await acme(browser);
  const workspace = await insertedWorkspace(id, olivia, 'Design');
  const email = newAddress();
  await invite(inviter, `/workspaces/${workspace}`, email);
  const emailed = await emailedInvitation(email);
  await page.goto(emailed);
  await link(page, 'Create an account').click();
  await expect(heading(page, 'Create an account')).toBeVisible();
  await page.getByLabel('Name', { exact: true }).fill('Nina New');
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill('fake-password-of-nina');
  await button(page, 'Create account').click();
  await expect(heading(page, 'Check your email')).toBeVisible();

  await page.goto(await emailedLink(email, '/verify-email'));
  await button(page, 'Verify email').click();
  await link(page, 'Continue').click();
  await expect(rows(page)).toHaveCount(1);
  await expect(main(page)).toContainText('No organizations yet');

  await page.goto(emailed);
  await acceptButton(page).click();
  await expect(page).toHaveURL(`${webOrigin()}/workspaces/${workspace}`);
  await expect(heading(page, 'Design')).toBeFocused();
  await expect(main(page)).toContainText('Your role: Member');
  // A member of the organization too, and of no other.
  await open(page, '/');
  const organizations = page.getByRole('list', { name: 'Organizations' }).getByRole('listitem');
  await expect(organizations).toHaveCount(1);
  await expect(organizations).toContainText('Acme');
  await expect(organizations).toContainText('Member');
  await expect(waiting(page)).toHaveCount(0);
});

for (const who of ['signed out', 'unverified'] as const) {
  test(`offers no way to accept for a person who is ${who}`, async ({ page }) => {
    const sent = acceptances(page);
    const account = who === 'unverified' ? await registeredAccount() : null;
    if (account !== null) await sessionOf(page.context(), account);
    await page.goto(`${webOrigin()}${PATH}#token=${UNKNOWN}`);
    const links = main(page).getByRole('link');
    if (account === null) {
      await expect(main(page)).toContainText(SIGNED_OUT);
      await expect(links).toHaveText(['Sign in', 'Create an account']);
      expect(await links.evaluateAll((all) => all.map((a) => a.getAttribute('href')))).toEqual([
        '/sign-in',
        '/register',
      ]);
      await expect(main(page).getByRole('button')).toHaveCount(0);
    } else {
      await expect(main(page)).toContainText(
        'Verify your email address first. Then open the link in the invitation email again.',
      );
      await expect(main(page)).toContainText(account.email);
      await expect(main(page).getByRole('button')).toHaveText(['Sign out']);
      await links.click();
      await expect(heading(page, 'Check your email')).toBeVisible();
    }
    expect(sent()).toBe(0);
  });
}

test('does not call an unreachable server signed out', async ({ page }) => {
  await sessionOf(page.context(), await verifiedAccount());
  // The real API is not taken away from the other pages, so the browser does not reach it here.
  await page.route('**/api/me', (route) => route.abort());
  await page.goto(`${webOrigin()}${PATH}#token=${UNKNOWN}`);
  await expect(alert(page)).toHaveText('The server could not be reached. Check your connection.');
  await expect(main(page).getByRole('link')).toHaveCount(0);
  await expect(acceptButton(page)).toHaveCount(0);
  await page.unroute('**/api/me');
  await button(page, 'Try again').click();
  await expect(acceptButton(page)).toBeVisible();
  await expect(heading(page, TITLE)).toBeFocused();
});

test('refuses the wrong account and keeps the invitation', async ({ page, browser }) => {
  const { scope, inviter } = await acme(browser);
  const [person, other] = [await verifiedAccount(), await verifiedAccount()];
  await invite(inviter, scope, person.email);
  const emailed = await emailedInvitation(person.email);
  await openLinkAs(page, other, emailed);
  await acceptButton(page).click();
  await expect(alert(page)).toHaveText(MISMATCH);
  await expect(main(page)).toContainText(`You are signed in as ${other.email}.`);
  await expect(main(page)).not.toContainText(person.email);
  await expect(unsure(page)).toHaveCount(0);
  await button(page, 'Sign out').click();
  await expect(main(page)).toContainText(SIGNED_OUT);

  await openLinkAs(page, person, emailed);
  await acceptButton(page).click();
  await expect(heading(page, 'Acme')).toBeVisible();
});

test('says why a sign-out failed', async ({ page }) => {
  await openLinkAs(page, await verifiedAccount(), `${webOrigin()}${PATH}#token=${UNKNOWN}`);
  await page.route('**/api/auth/logout', (route) => route.abort());
  await button(page, 'Sign out').click();
  await expect(alert(page)).toHaveText('The server could not be reached. Check your connection.');
  await expect(acceptButton(page)).toBeVisible();
});

for (const [code, text] of [
  [
    'MEMBERSHIP_DEACTIVATED',
    'Your access there is deactivated. Ask an owner of the organization to reactivate it.',
  ],
  [
    'ALREADY_HAS_ROLE',
    'You already have this role or a higher one, so there is nothing to accept.',
  ],
  [
    'READMISSION_NOT_ALLOWED',
    'You were removed from this organization. Only an invitation from one of its owners lets you join again.',
  ],
] as const) {
  test(`explains why: ${code}`, async ({ page, browser }) => {
    const { id, scope, inviter } = await acme(browser);
    const person = await verifiedAccount();
    if (code === 'READMISSION_NOT_ALLOWED') {
      // Of a workspace owner who is only a member of the organization.
      const wanda = await verifiedAccount('Wanda Lead');
      await addToOrganization(id, wanda);
      const workspace = await insertedWorkspace(id, wanda, 'Design');
      await invite(await browserOf(browser, wanda), `/workspaces/${workspace}`, person.email);
    } else {
      await invite(inviter, scope, person.email);
    }
    // What happened after the invitation was sent.
    await addToOrganization(id, person);
    if (code === 'MEMBERSHIP_DEACTIVATED') await setAccess(id, person, 'DEACTIVATED');
    if (code === 'READMISSION_NOT_ALLOWED') await setAccess(id, person, 'ENDED');

    await openLinkAs(page, person, await emailedInvitation(person.email));
    const answered = page.waitForResponse(ACCEPT);
    await acceptButton(page).click();
    expect(((await (await answered).json()) as { code: string }).code).toBe(code);
    await expect(alert(page)).toHaveText(text);
    await expect(unsure(page)).toHaveCount(0);
    await expect(heading(page, TITLE)).toBeVisible();
  });
}

test('says the same for every dead link', async ({ page, browser }) => {
  const { id, scope, inviter } = await acme(browser);
  const person = await verifiedAccount();
  await sessionOf(page.context(), person);
  const dead = async (fragment: string) => {
    await page.goto('about:blank');
    await page.goto(`${webOrigin()}${PATH}${fragment}`);
    if (tokenOf(fragment) !== '') await acceptButton(page).click();
    await expect(heading(page, NO_LINK), fragment.slice(0, 7)).toBeFocused();
    return main(page).innerText();
  };
  const text = await dead('');
  await expect(main(page).getByRole('paragraph')).toHaveText(NO_LINK_TEXT);
  await expect(main(page).getByRole('link')).toHaveText(['Go to the start page']);
  for (const fragment of ['#token=', '#token=short', `#token=${UNKNOWN}`]) {
    expect(await dead(fragment)).toBe(text);
  }

  const seen = new Set<string>();
  const invited = async () => {
    const invitation = await invite(inviter, scope, person.email);
    // The newest email: each invitation has its own.
    let fragment = '';
    await expect
      .poll(async () => {
        fragment = new URL(await emailedInvitation(person.email)).hash;
        return seen.has(fragment);
      })
      .toBe(false);
    seen.add(fragment);
    return { invitation, fragment };
  };
  const cancelled = await invited();
  await cancelInvitation(inviter, scope, cancelled.invitation);
  expect(await dead(cancelled.fragment)).toBe(text);
  const expired = await invited();
  await setInvitationExpiry(id, person.email, new Date(Date.now() - 1000));
  expect(await dead(expired.fragment)).toBe(text);
  const replaced = await invited();
  const resent = await inviter.request.post(
    `${webOrigin()}/api${scope}/invitations/${replaced.invitation}/resend`,
    { headers: { [CLIENT_VERSION_HEADER]: String(CLIENT_VERSION), Origin: webOrigin() } },
  );
  expect(resent.status()).toBe(201);
  expect(await dead(replaced.fragment)).toBe(text);
  await expect
    .poll(async () => seen.has(new URL(await emailedInvitation(person.email)).hash))
    .toBe(false);
  const used = new URL(await emailedInvitation(person.email)).hash;
  expect(await accept(browser, person, tokenOf(used))).toBe(200);
  expect(await dead(used)).toBe(text);
});

test('opens what the person was invited to, with the role', async ({ page, browser }) => {
  const { id, olivia, scope, inviter } = await acme(browser);
  const workspace = await insertedWorkspace(id, olivia, 'Design');
  const cases = [
    [scope, 'Acme'],
    [`/workspaces/${workspace}`, 'Design'],
  ] as const;
  for (const [index, [to, name]] of cases.entries()) {
    const person = await verifiedAccount();
    const role = index === 0 ? 'OWNER' : 'MEMBER';
    await invite(inviter, to, person.email, role);
    await sessionOf(page.context(), person);
    await open(page, '/settings');
    await page.goto(await emailedInvitation(person.email));
    await acceptButton(page).click();
    await expect(page).toHaveURL(`${webOrigin()}${to}`);
    await expect(heading(page, name)).toBeFocused();
    await expect(main(page)).toContainText(`Your role: ${role === 'OWNER' ? 'Owner' : 'Member'}`);
    // The used link is not in the history.
    await page.goBack();
    await expect(heading(page, 'Settings')).toBeVisible();
  }
});

test('activates a pending workspace', async ({ page, browser }) => {
  const { id, olivia, inviter } = await acme(browser);
  const workspace = await insertedWorkspace(id, undefined, 'Design');
  const scope: InvitationScope = `/workspaces/${workspace}`;
  // Olivia sees the pending workspace, and is then its first owner herself.
  await invite(inviter, scope, olivia.email, 'OWNER');
  await openAs(page, olivia, scope);
  const pending = main(page).getByText('This workspace becomes active when');
  await expect(pending).toBeVisible();
  await page.goto(await emailedInvitation(olivia.email));
  await acceptButton(page).click();
  await expect(heading(page, 'Design')).toBeVisible();
  await expect(main(page)).toContainText('Your role: Owner');
  await expect(pending).toHaveCount(0);
});

test('says what another try means', async ({ page, browser }) => {
  const { scope, inviter } = await acme(browser);
  const person = await verifiedAccount();
  await invite(inviter, scope, person.email);
  await openLinkAs(page, person, await emailedInvitation(person.email));
  // The real API accepts, and its answer is lost.
  await page.route(
    ACCEPT,
    async (route) => {
      expect((await route.fetch()).status()).toBe(200);
      await route.abort();
    },
    { times: 1 },
  );
  await acceptButton(page).click();
  await expect(unsure(page)).toHaveText(UNSURE);
  await acceptButton(page).click();
  await expect(heading(page, NO_LINK)).toBeFocused();
  await link(page, 'Go to the start page').click();
  await expect(link(page, 'Acme')).toBeVisible();
});

test.describe('the home page', () => {
  test('names each waiting invitation, and cannot accept one', async ({ page, browser }) => {
    const { id, olivia, scope, inviter } = await acme(browser);
    const person = await verifiedAccount();
    await openAs(page, person, '/');
    await expect(main(page)).toContainText('No organizations yet');
    await expect(waiting(page)).toHaveCount(0);

    const workspace = await insertedWorkspace(id, olivia, 'Design');
    await invite(inviter, scope, person.email, 'OWNER');
    await invite(inviter, `/workspaces/${workspace}`, person.email);
    const mine = page.waitForResponse(MINE);
    await comeBack(page);
    const { data } = (await (await mine).json()) as { data: { expiresAt: string }[] };
    await expect(rows(page)).toHaveCount(2);
    await expect(rows(page).nth(0)).toContainText(/^AcmeOwner · Expires \d/);
    await expect(rows(page).nth(1)).toContainText(/^AcmeWorkspace: DesignMember · Expires \d/);
    for (const [index, { expiresAt }] of data.entries()) {
      await expect(rows(page).nth(index).locator('time')).toHaveAttribute('datetime', expiresAt);
    }
    // First, so that nobody creates an organization of their own by mistake.
    await expect(main(page).locator('#my-invitations, #organizations')).toHaveText([
      'Your invitations',
      'Organizations',
    ]);
    await expect(waiting(page)).toContainText(
      'To accept an invitation, open the link in the email it came with.',
    );
    await expect(waiting(page).getByRole('button')).toHaveCount(0);
    await expect(waiting(page).getByRole('link')).toHaveCount(0);
  });

  test('says when they cannot be read', async ({ page, browser }) => {
    const { scope, inviter } = await acme(browser);
    const person = await verifiedAccount();
    await invite(inviter, scope, person.email);
    // Read three times before the error shows.
    await page.route(MINE, (route) => route.abort());
    await openAs(page, person, '/');
    await expect(waiting(page).getByRole('alert')).toHaveText(
      'The server could not be reached. Check your connection.',
    );
    await page.unroute(MINE);
    await button(page, 'Try again').click();
    await expect(rows(page)).toHaveCount(1);
    await expect(waiting(page).getByRole('alert')).toHaveCount(0);
  });

  test('never shows the invitations of A to B', async ({ page, context, browser }) => {
    const { scope, inviter } = await acme(browser);
    const [a, b] = [await verifiedAccount(), await verifiedAccount('Person B')];
    await invite(inviter, scope, a.email);
    await openAs(page, a, '/');
    await expect(rows(page)).toHaveCount(1);
    const answer = await holdAnswer(page, MINE, 'GET');
    await comeBack(page);
    await answer.arrived;
    const tab = await context.newPage();
    await context.clearCookies();
    await tab.goto(`${webOrigin()}/sign-in`);
    await tab.getByLabel('Email', { exact: true }).fill(b.email);
    await tab.getByLabel('Password', { exact: true }).fill(b.password);
    await button(tab, 'Sign in').click();
    await expect(accountMenu(tab)).toBeVisible();
    await expect(main(page)).toContainText('Person B');
    await answer.release();
    await expect(main(page)).toContainText('No organizations yet');
    await anotherRound(page);
    await expect(waiting(page)).toHaveCount(0);
  });
});

for (const colorScheme of ['dark', 'light'] as const) {
  test(`is accessible, by keyboard and on a phone: ${colorScheme}`, async ({ page, browser }) => {
    // Without a place to break.
    const longest = 'W'.repeat(100);
    const { id, olivia, inviter } = await acme(browser, longest);
    const workspace = await insertedWorkspace(id, olivia, longest);
    const person = await verifiedAccount();
    await invite(inviter, `/workspaces/${workspace}`, person.email);
    const emailed = await emailedInvitation(person.email);
    await page.emulateMedia({ colorScheme });
    const check = async () => {
      for (const size of [
        { width: 1280, height: 800 },
        { width: 390, height: 844 },
      ]) {
        await page.setViewportSize(size);
        // A change of page leaves the title empty for a moment, which axe would report.
        await expect(page).toHaveTitle(/Workaholyx$/);
        await expectAccessible(page);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(size.width);
      }
    };
    await page.goto(emailed);
    await expect(link(page, 'Create an account')).toBeVisible();
    await check();
    for (const name of ['Sign in', 'Create an account']) await expectFingerSize(link(page, name));
    await page.goto('about:blank');

    await openAs(page, person, '/');
    await expect(rows(page)).toHaveCount(1);
    await check();

    await openLinkAs(page, person, emailed);
    await check();
    for (const name of ['Accept invitation', 'Sign out']) {
      await expectFingerSize(button(page, name));
    }
    await expect(heading(page, TITLE)).toBeFocused();
    await page.route(ACCEPT, (route) => route.abort(), { times: 1 });
    await page.keyboard.press('Tab');
    await expect(acceptButton(page)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(alert(page)).toBeVisible();
    await expect(unsure(page)).toBeVisible();
    await expect(acceptButton(page)).toBeFocused();
    await check();
    await page.keyboard.press('Enter');
    await expect(heading(page, longest)).toBeFocused();

    await page.goto(emailed);
    await acceptButton(page).press('Enter');
    await expect(heading(page, NO_LINK)).toBeFocused();
    await check();
    await expectFingerSize(link(page, 'Go to the start page'));
  });
}
