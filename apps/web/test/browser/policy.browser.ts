// No page breaks its own content security policy, with a client ID for Google and without one. No
// axe here: it adds styles of its own, which the policy refuses. `/design-system` and the app's
// error page are watched in design-system.browser.ts.
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { type Account, clientAddress, registeredAccount, verifiedAccount } from './accounts';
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

for (const withClientId of [false, true]) {
  test(`no page breaks its policy: ${withClientId ? 'with' : 'without'} a client ID`, async ({
    page,
    context,
  }) => {
    const origin = withClientId ? googleWebOrigin() : webOrigin();
    await withGoogle(context);
    await answerStart(context);
    const violations = await watch(page);

    const visit = async ([path, title]: Visit) => {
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
    const visitAs = async (account: Account, visits: readonly Visit[]) => {
      await sessionOf(context, account);
      for (const each of visits) await visit(each);
    };

    for (const each of SIGNED_OUT) await visit(each);
    await visitAs(await registeredAccount(), [['/check-email', 'Check your email']]);
    const verified = await verifiedAccount();
    const organization = await insertedOrganization({ member: verified, name: 'Acme' });
    const workspace = await insertedWorkspace(organization, verified, 'Design');
    const board = await insertedBoard(workspace, verified, { name: 'Q1 close' });
    await visitAs(verified, [
      ['/', 'Welcome'],
      [`/accept-invitation#token=${TOKEN}`, 'Accept your invitation'],
      ['/organizations/new', 'New organization'],
      [`/organizations/${organization}`, 'Acme'],
      [`/organizations/${organization}/members`, 'Acme'],
      [`/organizations/${organization}/invitations`, 'Acme'],
      [`/organizations/${organization}/settings`, 'Acme'],
      [`/organizations/${organization}/workspaces/new`, 'New workspace'],
      [`/workspaces/${workspace}`, 'Design'],
      [`/workspaces/${workspace}/boards/new`, 'New board'],
      [`/boards/${board}/settings`, 'Board settings'],
      [`/workspaces/${workspace}/members`, 'Design'],
      [`/workspaces/${workspace}/invitations`, 'Design'],
      [`/workspaces/${workspace}/settings`, 'Design'],
      ['/workspaces/no-such-id', 'Page not found'],
      ['/organizations/no-such-id', 'Page not found'],
      ['/settings', 'Settings'],
      ['/settings/google', withClientId ? 'Link Google' : 'Page not found'],
    ]);
  });
}
