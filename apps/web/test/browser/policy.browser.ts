// No page breaks its own content security policy, with a client ID for Google and without one. No
// axe here: it adds styles of its own, which the policy refuses. `/design-system` and the app's
// error page are watched in design-system.browser.ts.
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { clientAddress, registeredAccount, verifiedAccount } from './accounts';
import { inMinutes, insertedCard } from './boards';
import { insertedBoard, insertedOrganization, insertedWorkspace } from './organizations';
import { googleButton, sessionOf, withGoogle } from './google-stand-in';
import { googleWebOrigin, webOrigin } from './stack';

test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': clientAddress() });
});

// Has the form of an emailed token and of a nonce, and opens nothing.
const TOKEN = 'x'.repeat(43);

/** Every violation from now on, in order, as `<path> <directive>`. */
async function watch(page: Page): Promise<string[]> {
  const violations: string[] = [];
  await page.exposeFunction('reportViolation', (text: string) => violations.push(text));
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', ({ effectiveDirective }) => {
      void (window as unknown as { reportViolation(text: string): Promise<void> }).reportViolation(
        `${location.pathname} ${effectiveDirective}`,
      );
    });
  });
  return violations;
}

/** The API's `start` of a link needs a client ID of its own, so its answer is written here. */
async function answerStart(context: BrowserContext): Promise<void> {
  const data = { nonce: TOKEN, expiresAt: '2030-01-01T00:00:00.000Z' };
  await context.route('**/api/me/google-link/start', (route) =>
    route.fulfill({ json: { data, errors: null, code: 'OK', status: 200 } }),
  );
}

type Visit = readonly [path: string, heading: string];
const SIGNED_OUT: readonly Visit[] = [
  ['/sign-in', 'Sign in'],
  ['/register', 'Create an account'],
  ['/forgot-password', 'Reset your password'],
  ['/verify-email', 'This link does not work'],
  [`/verify-email#token=${TOKEN}`, 'Verify your email'],
  ['/reset-password', 'This link does not work'],
  [`/reset-password#token=${TOKEN}`, 'Choose a new password'],
  ['/accept-invitation', 'This link does not work'],
  [`/accept-invitation#token=${TOKEN}`, 'Accept your invitation'],
  ['/no-such-page', 'Page not found'],
];

/** Returns a visit of one page in `context`, which fails when the page breaks its policy. */
async function visitor(page: Page, context: BrowserContext, withClientId: boolean) {
  const origin = withClientId ? googleWebOrigin() : webOrigin();
  await withGoogle(context);
  await answerStart(context);
  const violations = await watch(page);

  return async ([path, title]: Visit) => {
    await page.goto(`${origin}${path}`, { waitUntil: 'networkidle' });
    await expect(page.getByRole('heading', { name: title, level: 1 }), path).toBeVisible();
    if (withClientId && path === '/settings/google') {
      await page.getByRole('button', { name: 'Continue', exact: true }).click();
    }
    if (withClientId && ['/sign-in', '/register', '/settings/google'].includes(path)) {
      await expect(googleButton(page)).toBeVisible();
      await expect(page.frameLocator('iframe').getByRole('heading')).toBeVisible();
    }
    // One violation of ours comes last: it shows that the page is watched, and an earlier one
    // of the page itself would stand before it.
    await page.evaluate(() => {
      document.body.insertAdjacentHTML('beforeend', '<style>p { color: red }</style>');
    });
    const { pathname } = new URL(page.url());
    await expect.poll(() => violations, path).toEqual([`${pathname} style-src-elem`]);
    violations.length = 0;
    // Loaded anew also where only the fragment differs.
    await page.goto('about:blank');
  };
}

/** A verified account with an organization, a workspace and a board with a card to open. */
async function populated() {
  const verified = await verifiedAccount();
  const organization = await insertedOrganization({ member: verified, name: 'Acme' });
  const workspace = await insertedWorkspace(organization, verified, 'Design');
  const board = await insertedBoard(workspace, verified, { name: 'Q1 close' });
  const card = await insertedCard(board, verified, { title: 'First', dueAt: inMinutes(-60) });
  return { verified, organization, workspace, board, card };
}

// More than one test for each client ID: all the pages in one do not fit the time limit of a test.
for (const withClientId of [false, true]) {
  const client = `${withClientId ? 'with' : 'without'} a client ID`;

  test(`no page breaks its policy signed out, ${client}`, async ({ page, context }) => {
    const visit = await visitor(page, context, withClientId);
    for (const each of SIGNED_OUT) await visit(each);
  });

  test(`no page breaks its policy signed in, organization pages, ${client}`, async ({
    page,
    context,
  }) => {
    const visit = await visitor(page, context, withClientId);
    await sessionOf(context, await registeredAccount());
    await visit(['/check-email', 'Check your email']);
    const { verified, organization } = await populated();
    await sessionOf(context, verified);
    const pages: readonly Visit[] = [
      ['/', 'Welcome'],
      [`/accept-invitation#token=${TOKEN}`, 'Accept your invitation'],
      ['/organizations/new', 'New organization'],
      [`/organizations/${organization}`, 'Acme'],
      [`/organizations/${organization}/members`, 'Acme'],
      [`/organizations/${organization}/invitations`, 'Acme'],
      [`/organizations/${organization}/settings`, 'Acme'],
      [`/organizations/${organization}/workspaces/new`, 'New workspace'],
    ];
    for (const each of pages) await visit(each);
  });

  test(`no page breaks its policy signed in, workspace pages, ${client}`, async ({
    page,
    context,
  }) => {
    const visit = await visitor(page, context, withClientId);
    const { verified, workspace, board, card } = await populated();
    await sessionOf(context, verified);
    const pages: readonly Visit[] = [
      [`/workspaces/${workspace}`, 'Design'],
      [`/workspaces/${workspace}/boards/new`, 'New board'],
      [`/boards/${board}`, 'Q1 close'],
      [`/boards/${board}/cards/${card}`, 'Q1 close'],
      [`/boards/${board}/settings`, 'Board settings'],
      [`/workspaces/${workspace}/members`, 'Design'],
      [`/workspaces/${workspace}/invitations`, 'Design'],
      [`/workspaces/${workspace}/settings`, 'Design'],
      ['/workspaces/no-such-id', 'Page not found'],
      ['/organizations/no-such-id', 'Page not found'],
      ['/settings', 'Settings'],
      ['/settings/google', withClientId ? 'Link Google' : 'Page not found'],
    ];
    for (const each of pages) await visit(each);
  });
}
