// Workspaces: the list on the organization page, creating one, its page, and what an address that
// must not open looks like. Nothing is stood in for, except where a test says so.
import { expect, type Page, type Route, test } from '@playwright/test';
import { CLIENT_VERSION, CLIENT_VERSION_HEADER } from '@workaholyx/contracts';
import { expectAccessible } from './accessible';
import { accountMenu } from './account-menu';
import { type Account, clientAddress, verifiedAccount } from './accounts';
import { expectFingerSize } from './finger-size';
import { sessionOf } from './google-stand-in';
import {
  addToWorkspace,
  button,
  changes,
  comeBack,
  comeBackAndRead,
  createEnded,
  deactivateInWorkspace,
  heading,
  holdAnswer,
  holdCreate,
  insertedOrganization,
  insertedWorkspace,
  insertMembers,
  link,
  main,
  openAs,
  received,
  refuse,
  setAccess,
} from './organizations';
import { webOrigin } from './stack';

test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': clientAddress() });
});

const rows = (page: Page) => page.getByRole('list', { name: 'Workspaces' }).getByRole('listitem');
const name = (page: Page) => page.getByLabel('Name', { exact: true });
const description = (page: Page) => page.getByLabel('Description (optional)', { exact: true });
const zone = (page: Page) => page.getByLabel('Time zone', { exact: true });
const MAY_EXIST = /the workspace may exist already/;
const NO_ROLE =
  'You have no role in this workspace. You can see it as an owner of the organization.';
const PENDING = /becomes active when its first owner accepts an invitation\. Whoever created it/;
const listPath = (organization: string) => `/api/organizations/${organization}/workspaces`;
const listUrl = (organization: string) => `**${listPath(organization)}`;
const form = (organization: string) => `/organizations/${organization}/workspaces/new`;

async function create(page: Page, workspace: string): Promise<void> {
  await name(page).fill(workspace);
  await button(page, 'Create workspace').click();
}

/** The zone the API stored for the workspace whose page is open. */
async function storedZone(page: Page): Promise<string> {
  await expect(page).toHaveURL(/\/workspaces\/[0-9a-f-]{36}$/);
  const id = new URL(page.url()).pathname.split('/').at(-1) ?? '';
  const response = await page.context().request.get(`${webOrigin()}/api/workspaces/${id}`, {
    headers: { [CLIENT_VERSION_HEADER]: String(CLIENT_VERSION) },
  });
  return ((await response.json()) as { data: { timezone: string } }).data.timezone;
}

/** The API creates it, and the page hears nothing back. */
const lost = async (route: Route) => {
  await route.fetch();
  await route.abort();
};

/** An organization of `account` with a workspace owner who is somebody else. */
async function organizationWithOwner(account: Account, role: 'OWNER' | 'MEMBER' = 'OWNER') {
  const organization = await insertedOrganization({ member: account, name: 'Acme', role });
  const [other] = await insertMembers(organization, [{ name: 'Other Person' }]);
  if (other === undefined) throw new Error('No member was inserted.');
  return { organization, other };
}

test.describe('the list', () => {
  test('shows an Owner every workspace, the pending ones marked', async ({ page }) => {
    const account = await verifiedAccount();
    const { organization, other } = await organizationWithOwner(account);
    await insertedWorkspace(organization, other, 'Alpha');
    await insertedWorkspace(organization, undefined, 'Beta');
    const gamma = await insertedWorkspace(organization, other, 'Gamma');
    await addToWorkspace(organization, gamma, account);
    await openAs(page, account, `/organizations/${organization}`);
    await expect(rows(page)).toHaveText(['Alpha', 'BetaPending', 'GammaMember']);
    for (const each of ['Alpha', 'Beta', 'Gamma']) await expect(link(page, each)).toBeVisible();
    await expect(link(page, 'New workspace')).toBeVisible();
  });

  test('shows a Member only their own, and no way to create one', async ({ page }) => {
    const account = await verifiedAccount();
    const { organization, other } = await organizationWithOwner(account, 'MEMBER');
    await insertedWorkspace(organization, other, 'Alpha');
    const gamma = await insertedWorkspace(organization, other, 'Gamma');
    await openAs(page, account, `/organizations/${organization}`);
    await expect(
      main(page).getByText('You are not in any workspace of this organization.'),
    ).toBeVisible();
    await expect(link(page, 'New workspace')).toHaveCount(0);
    await addToWorkspace(organization, gamma, account);
    await comeBack(page);
    await expect(rows(page)).toHaveText(['GammaMember']);
    await expect(link(page, 'New workspace')).toHaveCount(0);
  });

  test('tells an Owner that there is none yet, with the way to create one', async ({ page }) => {
    const account = await verifiedAccount();
    const organization = await insertedOrganization({ member: account, name: 'Acme' });
    await openAs(page, account, `/organizations/${organization}`);
    await expect(main(page).getByRole('heading', { name: 'No workspaces yet' })).toBeVisible();
    await expect(link(page, 'New workspace')).toHaveCount(1);
  });

  test('reads the organization again when the list is refused', async ({ page }) => {
    const account = await verifiedAccount();
    const { organization } = await organizationWithOwner(account, 'MEMBER');
    await openAs(page, account, `/organizations/${organization}`);
    await expect(main(page).getByText('You are not in any workspace')).toBeVisible();
    // Settings reads no list, so only the list asks the API anew on the way back.
    await main(page).getByRole('link', { name: 'Settings' }).click();
    await setAccess(organization, account, 'DEACTIVATED');
    await main(page).getByRole('link', { name: 'Overview' }).click();
    await expect(heading(page, 'Access suspended')).toBeVisible();
  });

  for (const role of ['MEMBER', 'OWNER'] as const) {
    test(`shows a deactivated role to an organization ${role}`, async ({ page }) => {
      const account = await verifiedAccount();
      const { organization, other } = await organizationWithOwner(account, role);
      const id = await insertedWorkspace(organization, other, 'Alpha');
      await addToWorkspace(organization, id, account, 'MEMBER', 'DEACTIVATED');
      await openAs(page, account, `/organizations/${organization}`);
      await expect(rows(page)).toHaveText(['AlphaMemberDeactivated']);
      // Only an owner of the organization can still open it.
      await expect(link(page, 'Alpha')).toHaveCount(role === 'OWNER' ? 1 : 0);
      if (role === 'MEMBER') return;
      await link(page, 'Alpha').click();
      await expect(heading(page, 'Alpha')).toBeFocused();
      await expect(main(page).getByText('Your role: Member (deactivated)')).toBeVisible();
    });
  }
});

test.describe('creating', () => {
  test('creates a pending workspace that its creator does not own', async ({ page }) => {
    const account = await verifiedAccount();
    const organization = await insertedOrganization({ member: account, name: 'Acme' });
    await openAs(page, account, `/organizations/${organization}`);
    await link(page, 'New workspace').click();
    await expect(heading(page, 'New workspace')).toBeFocused();
    await description(page).fill('Makes everything.');
    await create(page, 'Design');
    await expect(heading(page, 'Design')).toBeFocused();
    await expect(main(page).getByText(NO_ROLE)).toBeVisible();
    await expect(main(page).getByText(PENDING)).toBeVisible();
    await expect(main(page).getByText('Makes everything.')).toBeVisible();
    await expect(
      main(page).getByText('Boards can be created once the workspace is active.'),
    ).toBeVisible();
    await main(page).getByRole('link', { name: 'Acme' }).click();
    await expect(rows(page)).toHaveText(['DesignPending']);
  });

  test.describe('in Jakarta', () => {
    test.use({ timezoneId: 'Asia/Jakarta' });

    for (const [what, chosen] of [
      ['the zone of the browser', null],
      ['a zone the person chose', 'Europe/Berlin'],
    ] as const) {
      test(`stores ${what}`, async ({ page }) => {
        const account = await verifiedAccount();
        const organization = await insertedOrganization({ member: account, name: 'Acme' });
        await openAs(page, account, form(organization));
        await expect(zone(page)).toHaveValue('Asia/Jakarta');
        if (chosen !== null) await zone(page).selectOption(chosen);
        await create(page, 'Design');
        expect(await storedZone(page)).toBe(chosen ?? 'Asia/Jakarta');
      });
    }
  });

  test('points at a refused name and sends nothing', async ({ page }) => {
    const account = await verifiedAccount();
    const organization = await insertedOrganization({ member: account, name: 'Acme' });
    await openAs(page, account, form(organization));
    const sent = await received(async () => {
      await button(page, 'Create workspace').click();
      await expect(name(page)).toBeFocused();
      await expect(name(page)).toHaveAccessibleDescription(/at most 100 characters/);
    });
    expect(changes(sent)).toEqual([]);
  });

  test('tells a Member that only an owner can create one', async ({ page }) => {
    const account = await verifiedAccount();
    const { organization } = await organizationWithOwner(account, 'MEMBER');
    await openAs(page, account, form(organization));
    await expect(heading(page, 'New workspace')).toBeVisible();
    await expect(
      main(page).getByText('Only an owner of the organization can create a workspace.'),
    ).toBeVisible();
    await expect(button(page, 'Create workspace')).toHaveCount(0);
  });

  for (const [what, end, listed] of [
    ['no answer', lost, ['DesignPending']],
    ['a 500', (route: Route) => refuse(route, 500, 'INTERNAL_ERROR'), []],
  ] as const) {
    test(`says after ${what} that the workspace may exist, and lists them`, async ({ page }) => {
      const account = await verifiedAccount();
      const organization = await insertedOrganization({ member: account, name: 'Acme' });
      await openAs(page, account, form(organization));
      let posts = 0;
      page.on('request', (request) => {
        if (request.method() === 'POST') posts += 1;
      });
      const request = await holdCreate(page, listUrl(organization));
      await create(page, 'Design');
      await request.arrived;
      request.end(end);
      await expect(main(page).getByText(MAY_EXIST)).toBeVisible();
      await expect(
        main(page).getByText('We could not find out whether the workspace was created.'),
      ).toBeVisible();
      if (listed.length === 0) {
        await expect(main(page).getByText('There are no workspaces yet.')).toBeVisible();
      } else await expect(rows(page)).toHaveText(listed);
      await expect(name(page)).toHaveValue('Design');
      expect(posts).toBe(1);
    });
  }

  test('leaves a person who has gone elsewhere where they are', async ({ page }) => {
    const account = await verifiedAccount();
    const organization = await insertedOrganization({ member: account, name: 'Acme' });
    await openAs(page, account, form(organization));
    const request = await holdCreate(page, listUrl(organization));
    await create(page, 'Design');
    await request.arrived;
    await main(page).getByRole('link', { name: 'Acme' }).click();
    await expect(main(page).getByText('No workspaces yet')).toBeVisible();
    const ended = createEnded(page, listPath(organization));
    request.end((route) => route.continue());
    await ended;
    await expect(rows(page)).toHaveText(['DesignPending']);
    await expect(page).toHaveURL(`${webOrigin()}/organizations/${organization}`);
  });

  test('keeps the form out of the history', async ({ page }) => {
    const account = await verifiedAccount();
    const organization = await insertedOrganization({ member: account, name: 'Acme' });
    await openAs(page, account, `/organizations/${organization}`);
    await link(page, 'New workspace').click();
    await create(page, 'Design');
    await expect(heading(page, 'Design')).toBeVisible();
    await page.goBack();
    await expect(heading(page, 'Acme')).toBeVisible();
    await expect(page).toHaveURL(`${webOrigin()}/organizations/${organization}`);
  });

  test('keeps the note of one organization apart from another', async ({ page }) => {
    const account = await verifiedAccount();
    const acme = await insertedOrganization({ member: account, name: 'Acme' });
    await insertedOrganization({ member: account, name: 'Bravo' });
    // To the form of another organization, without a page load, which would forget the note.
    const toForm = async (organization: string) => {
      await main(page).getByRole('link', { name: 'Organizations' }).click();
      await link(page, organization).click();
      await link(page, 'New workspace').first().click();
      await expect(name(page)).toBeVisible();
    };

    await openAs(page, account, form(acme));
    const request = await holdCreate(page, listUrl(acme));
    await create(page, 'Design');
    await request.arrived;
    await main(page).getByRole('link', { name: 'Acme' }).click();
    await expect(main(page).getByText('No workspaces yet')).toBeVisible();
    const ended = createEnded(page, listPath(acme));
    request.end((route) => refuse(route, 500, 'INTERNAL_ERROR'));
    await ended;

    await toForm('Bravo');
    await expect(main(page).getByText(MAY_EXIST)).toHaveCount(0);
    // Leaving this form says nothing about the other one.
    await main(page).getByRole('link', { name: 'Bravo' }).click();
    await toForm('Acme');
    await expect(main(page).getByText(MAY_EXIST)).toBeVisible();
  });

  test('keeps the note of a form whose address was written in capitals', async ({ page }) => {
    const account = await verifiedAccount();
    const organization = await insertedOrganization({ member: account, name: 'Acme' });
    await openAs(page, account, form(organization.toUpperCase()));
    const request = await holdCreate(page, listUrl(organization));
    await create(page, 'Design');
    await request.arrived;
    await main(page).getByRole('link', { name: 'Acme' }).click();
    await expect(link(page, 'New workspace')).toBeVisible();
    // This link writes the ID as the API does.
    await link(page, 'New workspace').click();
    await expect(main(page).getByText(MAY_EXIST)).toBeVisible();
  });

  test('sends no workspace for somebody else', async ({ page, context }) => {
    const [a, b] = [await verifiedAccount('Person A'), await verifiedAccount('Person B')];
    const organization = await insertedOrganization({ member: a, name: 'Acme' });
    await openAs(page, a, form(organization));
    await sessionOf(context, b);
    const sent = await received(async () => {
      await create(page, 'Design');
      await expect(accountMenu(page)).toHaveAccessibleName('Account menu, PB');
      await expect(heading(page, 'Page not found')).toBeVisible();
    });
    expect(changes(sent)).toEqual([]);
  });
});

test.describe('one workspace', () => {
  for (const [who, organizationRole, workspaceRole, line] of [
    ['a Workspace Owner', 'MEMBER', 'OWNER', 'Your role: Owner'],
    ['a Workspace Member', 'MEMBER', 'MEMBER', 'Your role: Member'],
    ['an Organization Owner without a role in it', 'OWNER', null, NO_ROLE],
  ] as const) {
    test(`opens for ${who}`, async ({ page }) => {
      const account = await verifiedAccount();
      const { organization, other } = await organizationWithOwner(account, organizationRole);
      const id = await insertedWorkspace(organization, other, 'Design');
      if (workspaceRole !== null) await addToWorkspace(organization, id, account, workspaceRole);
      await openAs(page, account, `/workspaces/${id}`);
      await expect(heading(page, 'Design')).toBeVisible();
      await expect(main(page).getByText(line, { exact: true })).toBeVisible();
      await expect(main(page).getByText(PENDING)).toHaveCount(0);
      await main(page).getByRole('link', { name: 'Acme' }).click();
      await expect(heading(page, 'Acme')).toBeFocused();
    });
  }

  test('keeps the page, with the error above it, when a later read fails', async ({ page }) => {
    const account = await verifiedAccount();
    const organization = await insertedOrganization({ member: account, name: 'Acme' });
    const id = await insertedWorkspace(organization, account, 'Design');
    await openAs(page, account, `/workspaces/${id}`);
    await expect(heading(page, 'Design')).toBeVisible();
    // The workspace and the organization are two reads, and either of them can fail.
    for (const url of [`**/api/workspaces/${id}`, `**/api/organizations/${organization}`]) {
      await page.route(url, (route) => refuse(route, 429, 'RATE_LIMITED'));
      await comeBackAndRead(page, url);
      await expect(main(page).getByRole('alert')).toContainText('Too many attempts');
      await expect(heading(page, 'Design')).toBeVisible();
      await expect(main(page).getByRole('heading', { name: 'No boards yet' })).toBeVisible();
      await page.unroute(url);
      await button(page, 'Try again').click();
      await expect(main(page).getByRole('alert')).toHaveCount(0);
    }
  });

  test('reads again with one "Try again" all that failed, and nothing else', async ({ page }) => {
    const account = await verifiedAccount();
    const organization = await insertedOrganization({ member: account, name: 'Acme' });
    const id = await insertedWorkspace(organization, account, 'Design');
    await openAs(page, account, `/workspaces/${id}`);
    // The list of boards, which is read too and does not fail.
    await expect(main(page).getByRole('heading', { name: 'No boards yet' })).toBeVisible();
    const urls = [`**/api/workspaces/${id}`, `**/api/organizations/${organization}`];
    for (const url of urls) await page.route(url, (route) => refuse(route, 429, 'RATE_LIMITED'));
    for (const url of urls) await comeBackAndRead(page, url);
    // The list is read with them each time: that has to be over before the reads are counted.
    await comeBackAndRead(page, `**/api/workspaces/${id}/boards`);
    for (const url of urls) await page.unroute(url);
    const reads = await received(async () => {
      await button(page, 'Try again').click();
      await expect(main(page).getByRole('alert')).toHaveCount(0);
    });
    expect(reads.sort()).toEqual([`GET /organizations/${organization}`, `GET /workspaces/${id}`]);
  });

  test('reads again with the "Try again" of a list all that failed, and nothing else', async ({
    page,
  }) => {
    const account = await verifiedAccount();
    const organization = await insertedOrganization({ member: account, name: 'Acme' });
    const id = await insertedWorkspace(organization, account, 'Design');
    await openAs(page, account, `/workspaces/${id}`);
    await expect(main(page).getByRole('heading', { name: 'No boards yet' })).toBeVisible();
    const workspace = `**/api/workspaces/${id}`;
    const urls = [workspace, `**/api/organizations/${organization}`, `${workspace}/boards`];
    for (const url of urls) await page.route(url, (route) => refuse(route, 429, 'RATE_LIMITED'));
    for (const url of urls) await comeBackAndRead(page, url);
    // One above the page, which shows one of its two failures at a time, and one of the list.
    await expect(main(page).getByRole('alert')).toHaveCount(2);
    for (const url of urls) await page.unroute(url);
    const ofList = page.getByRole('region', { name: 'Boards' });
    const tryAgain = async () => {
      await ofList.getByRole('button', { name: 'Try again' }).click();
      await expect(main(page).getByRole('alert')).toHaveCount(0);
    };
    expect((await received(tryAgain)).sort()).toEqual([
      `GET /organizations/${organization}`,
      `GET /workspaces/${id}`,
      `GET /workspaces/${id}/boards`,
    ]);

    // Only the list failed now: the workspace and the organization are not read with it. A refusal
    // is kept as data and not as a failure, and the list is read again all the same.
    for (const [status, code] of [
      [429, 'RATE_LIMITED'],
      [403, 'FORBIDDEN'],
    ] as const) {
      await page.route(`${workspace}/boards`, (route) => refuse(route, status, code));
      await comeBackAndRead(page, `${workspace}/boards`);
      // A refusal reads the workspace again: that has to be over before the reads are counted.
      await comeBackAndRead(page, workspace);
      await expect(ofList.getByRole('alert')).toBeVisible();
      await page.unroute(`${workspace}/boards`);
      expect(await received(tryAgain)).toEqual([`GET /workspaces/${id}/boards`]);
    }
  });

  test('shows nothing of the workspace or organization seen before', async ({ page }) => {
    const account = await verifiedAccount();
    const acme = await insertedOrganization({ member: account, name: 'Acme' });
    const bravo = await insertedOrganization({ member: account, name: 'Bravo' });
    const alpha = await insertedWorkspace(acme, account, 'Alpha');
    const beta = await insertedWorkspace(acme, account, 'Beta');
    await insertedWorkspace(bravo, account, 'Gamma');
    // Only links from here on: a page load would empty the cache.
    await openAs(page, account, `/workspaces/${alpha}`);
    await expect(heading(page, 'Alpha')).toBeVisible();
    await main(page).getByRole('link', { name: 'Acme' }).click();
    const workspace = await holdAnswer(page, `**/api/workspaces/${beta}`, 'GET');
    await link(page, 'Beta').click();
    await workspace.arrived;
    await expect(main(page).getByRole('status', { name: 'Loading' })).toBeVisible();
    await expect(main(page)).not.toContainText('Alpha');
    await workspace.release();
    await expect(heading(page, 'Beta')).toBeVisible();

    await main(page).getByRole('link', { name: 'Acme' }).click();
    await expect(rows(page)).toHaveText(['AlphaOwner', 'BetaOwner']);
    await main(page).getByRole('link', { name: 'Organizations' }).click();
    const list = await holdAnswer(page, listUrl(bravo), 'GET');
    await link(page, 'Bravo').click();
    await list.arrived;
    await expect(heading(page, 'Bravo')).toBeVisible();
    await expect(rows(page)).toHaveCount(0);
    await list.release();
    await expect(rows(page)).toHaveText(['GammaOwner']);
  });

  test('looks the same for every workspace the person may not know of', async ({ page }) => {
    const account = await verifiedAccount();
    const { organization, other } = await organizationWithOwner(account, 'MEMBER');
    // An owner of one workspace is nobody in another one.
    await insertedWorkspace(organization, account, 'Mine');
    const theirs = await insertedWorkspace(organization, other, 'Theirs');
    const pending = await insertedWorkspace(organization, undefined, 'Pending');
    const stranger = await verifiedAccount();
    const foreign = await insertedWorkspace(
      await insertedOrganization({ member: stranger, name: 'Foreign' }),
      stranger,
      'Elsewhere',
    );
    const unknown = '0190c1de-0000-7000-8000-000000000000';
    const seen = new Set<string>();
    await sessionOf(page.context(), account);
    for (const id of [unknown, 'no-such-id', '..%2Fme', foreign, theirs, pending]) {
      await page.goto(`${webOrigin()}/workspaces/${id}`);
      await expect(heading(page, 'Page not found')).toBeVisible();
      seen.add(await main(page).innerText());
    }
    expect([...seen]).toHaveLength(1);
  });

  for (const where of ['workspace', 'organization'] as const) {
    test(`says that the access is suspended in the ${where}`, async ({ page }) => {
      const account = await verifiedAccount();
      const { organization, other } = await organizationWithOwner(account, 'MEMBER');
      const id = await insertedWorkspace(organization, other, 'Design');
      const status = where === 'workspace' ? 'DEACTIVATED' : 'ACTIVE';
      await addToWorkspace(organization, id, account, 'MEMBER', status);
      if (where === 'organization') await setAccess(organization, account, 'DEACTIVATED');
      await openAs(page, account, `/workspaces/${id}`);
      await expect(heading(page, 'Access suspended')).toBeVisible();
      // An owner of the organization can lift either of the two, and the page is not told which it is.
      await expect(main(page)).toContainText(
        'Your access to this workspace is suspended. An owner of the organization can restore it.',
      );
      await expect(main(page)).not.toContainText('Design');
      await expect(main(page)).not.toContainText('Acme');
    });
  }
});

const location = (page: Page) => page.getByRole('navigation', { name: 'Location' });
const switcher = (page: Page, workspace: string) =>
  location(page).getByRole('button', { name: workspace });
const items = (page: Page) => page.getByRole('menu').getByRole('menuitem');

test.describe('the location', () => {
  async function three(account: Account) {
    const { organization, other } = await organizationWithOwner(account, 'MEMBER');
    const ids: string[] = [];
    for (const each of ['Alpha', 'Beta', 'Delta']) {
      const id = await insertedWorkspace(organization, other, each);
      const status = each === 'Delta' ? 'DEACTIVATED' : 'ACTIVE';
      await addToWorkspace(organization, id, account, 'MEMBER', status);
      ids.push(id);
    }
    return { organization, alpha: ids[0] ?? '' };
  }

  test('leads to another workspace, and to all of them', async ({ page }) => {
    const account = await verifiedAccount();
    const { organization, alpha } = await three(account);
    await openAs(page, account, `/workspaces/${alpha}`);
    await switcher(page, 'Alpha').click();
    // Neither the one on the page nor the one the person may not open.
    await expect(items(page)).toHaveText(['All workspaces', 'Beta']);
    await items(page).filter({ hasText: 'Beta' }).click();
    await expect(heading(page, 'Beta')).toBeFocused();
    // Back to one that was read before, whose name the bar knows at once.
    await switcher(page, 'Beta').click();
    await expect(items(page)).toHaveText(['All workspaces', 'Alpha']);
    await items(page).filter({ hasText: 'Alpha' }).click();
    await expect(page.getByRole('menu')).toHaveCount(0);
    // A menu gives the focus back in a task of its own after it is gone.
    await page.evaluate(() => new Promise((done) => setTimeout(done)));
    await expect(heading(page, 'Alpha')).toBeFocused();
    await switcher(page, 'Alpha').click();
    await items(page).filter({ hasText: 'All workspaces' }).click();
    await expect(heading(page, 'Acme')).toBeFocused();
    await expect(page).toHaveURL(`${webOrigin()}/organizations/${organization}`);
    await expect(location(page)).toHaveCount(0);
  });

  test('reads the list only when the menu is opened', async ({ page }) => {
    const account = await verifiedAccount();
    const { organization, alpha } = await three(account);
    // As the API is asked, without the web app's `/api`.
    const read = `GET /organizations/${organization}/workspaces`;
    const before = await received(async () => {
      await openAs(page, account, `/workspaces/${alpha}`);
      await expect(switcher(page, 'Alpha')).toBeVisible();
    });
    expect(before).not.toContain(read);
    const answer = await holdAnswer(page, listUrl(organization), 'GET');
    await switcher(page, 'Alpha').click();
    await answer.arrived;
    // The way to the organization does not wait for the list.
    await expect(items(page).first()).toHaveText('All workspaces');
    await expect(page.getByRole('menu').getByRole('status', { name: 'Loading' })).toBeVisible();
    await answer.release();
    await expect(items(page)).toHaveText(['All workspaces', 'Beta']);
  });

  test('says when the workspaces cannot be read, also above rows read before', async ({ page }) => {
    const account = await verifiedAccount();
    const { organization, alpha } = await three(account);
    await openAs(page, account, `/workspaces/${alpha}`);
    const message = 'The server could not be reached. Check your connection.';
    const failure = page.getByRole('menu').getByText(message);
    // What a screen reader is told of, as it changes.
    const told = location(page).locator('[aria-live="assertive"]');
    const fail = () => page.route(listUrl(organization), (route) => route.abort());
    await fail();
    await switcher(page, 'Alpha').click();
    await expect(failure).toBeVisible();
    await expect(told).toHaveText(message);
    await expect(items(page)).toHaveText(['All workspaces']);
    await expectAccessible(page);
    await page.keyboard.press('Escape');
    // Not while the closing menu still fades: the click would close it again.
    await expect(page.getByRole('menu')).toHaveCount(0);
    // Else the next failure would not be announced.
    await expect(told).toHaveText('');
    await page.unroute(listUrl(organization));
    await switcher(page, 'Alpha').click();
    await expect(items(page)).toHaveText(['All workspaces', 'Beta']);
    await expect(failure).toHaveCount(0);
    // Nothing is said to be missing from a list that is whole.
    await expect(told).toHaveText('');
    await expect(page.getByRole('menu').getByText('More workspaces')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await fail();
    await switcher(page, 'Alpha').click();
    await expect(failure).toBeVisible();
    await expect(items(page)).toHaveText(['All workspaces', 'Beta']);
  });

  /** Opens the menu by keyboard while its list, never read before, is held back. */
  async function openedByKeyboard(page: Page, names: readonly string[]) {
    const account = await verifiedAccount();
    const organization = await insertedOrganization({ member: account, name: 'Acme' });
    const id = await insertedWorkspace(organization, account, 'Alpha');
    for (const each of names) await insertedWorkspace(organization, undefined, each);
    await openAs(page, account, `/workspaces/${id}`);
    const answer = await holdAnswer(page, listUrl(organization), 'GET');
    await switcher(page, 'Alpha').focus();
    await page.keyboard.press('Enter');
    await answer.arrived;
    const all = items(page).filter({ hasText: 'All workspaces' });
    await expect(all).toBeFocused();
    await answer.release();
    await expect(items(page)).toHaveCount(names.length + 1);
    return { organization, all };
  }

  test('starts on an item in view when opened by keyboard before the list is read', async ({
    page,
  }) => {
    const names = Array.from({ length: 40 }, (_, number) => `Workspace ${String(number)}`);
    const { all } = await openedByKeyboard(page, names);
    await expect(all).toBeFocused();
    await expect(all).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('ArrowDown');
    await expect(items(page).nth(1)).toBeFocused();
  });

  test('opens what was chosen when Enter comes with the list', async ({ page }) => {
    const { organization } = await openedByKeyboard(page, ['Beta', 'Delta']);
    await page.keyboard.press('Enter');
    await expect(heading(page, 'Acme')).toBeFocused();
    await expect(page).toHaveURL(`${webOrigin()}/organizations/${organization}`);
  });

  test('reads nothing of an address the page has turned down', async ({ page }) => {
    const account = await verifiedAccount();
    const id = '0199a000-0000-7000-8000-000000000000';
    await openAs(page, account, `/workspaces/${id}`);
    await expect(heading(page, 'Page not found')).toBeVisible();
    const requests = await received(async () => {
      await comeBack(page);
      // The window getting the focus reads who is signed in: by its answer every read is sent.
      const me = page.waitForResponse('**/api/me');
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await (await me).finished();
    });
    expect(requests).toContain('GET /me');
    expect(requests).not.toContain(`GET /workspaces/${id}`);
  });

  test('keeps the way to the organization after more workspaces than one page', async ({
    page,
  }) => {
    const account = await verifiedAccount();
    const organization = await insertedOrganization({ member: account, name: 'Acme' });
    const first = await insertedWorkspace(organization, account, 'Alpha');
    for (let number = 0; number < 50; number += 1) {
      await insertedWorkspace(organization, undefined, `Workspace ${String(number)}`);
    }
    await openAs(page, account, `/workspaces/${first}`);
    await switcher(page, 'Alpha').click();
    await expect(items(page).first()).toHaveText('All workspaces');
    await expect(items(page)).toHaveCount(50);
    const more = 'More workspaces are listed under All workspaces.';
    await expect(page.getByRole('menu').getByText(more)).toBeVisible();
    await expect(location(page).locator('[aria-live="assertive"]')).toHaveText(more);
    await expectAccessible(page);
  });

  test('is left out on a phone', async ({ page }) => {
    const account = await verifiedAccount();
    const organization = await insertedOrganization({ member: account, name: 'Acme' });
    const id = await insertedWorkspace(organization, account, 'W'.repeat(100));
    await openAs(page, account, `/workspaces/${id}`);
    await page.setViewportSize({ width: 768, height: 800 });
    await expect(location(page)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(768);
    await expect(accountMenu(page)).toBeInViewport({ ratio: 1 });
    await switcher(page, 'W'.repeat(100)).click();
    await expectAccessible(page);
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 767, height: 800 });
    await expect(location(page)).toBeHidden();
  });

  for (const where of ['workspace', 'organization'] as const) {
    test(`goes when the access to the ${where} is taken away`, async ({ page }) => {
      const account = await verifiedAccount();
      const { organization, other } = await organizationWithOwner(account, 'MEMBER');
      const id = await insertedWorkspace(organization, other, 'Design');
      await addToWorkspace(organization, id, account);
      await openAs(page, account, `/workspaces/${id}`);
      await expect(switcher(page, 'Design')).toBeVisible();
      if (where === 'workspace') await deactivateInWorkspace(id, account);
      else await setAccess(organization, account, 'DEACTIVATED');
      await comeBack(page);
      await expect(heading(page, 'Access suspended')).toBeVisible();
      await expect(location(page)).toHaveCount(0);
      await expect(page.getByRole('banner')).not.toContainText('Design');
    });
  }

  test('never shows the workspace of the person before', async ({ page, context }) => {
    const [a, b] = [await verifiedAccount('Person A'), await verifiedAccount('Person B')];
    const organization = await insertedOrganization({ member: a, name: 'Acme' });
    const id = await insertedWorkspace(organization, a, 'Design');
    await openAs(page, a, `/workspaces/${id}`);
    await expect(switcher(page, 'Design')).toBeVisible();
    await sessionOf(context, b);
    // The window getting the focus is when the page asks again who is signed in.
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(accountMenu(page)).toHaveAccessibleName('Account menu, PB');
    await expect(heading(page, 'Page not found')).toBeVisible();
    await expect(location(page)).toHaveCount(0);
    await expect(page.getByRole('banner')).not.toContainText('Design');
  });
});

test('keeps the bar above the rows that scroll under it', async ({ page }) => {
  const account = await verifiedAccount();
  const organization = await insertedOrganization({ member: account, name: 'Acme' });
  for (let number = 0; number < 8; number += 1) {
    await insertedWorkspace(organization, account, `Workspace ${String(number)}`);
  }
  await openAs(page, account, `/organizations/${organization}`);
  await page.setViewportSize({ width: 390, height: 400 });
  await expect(rows(page)).toHaveCount(8);
  const topmostInBar = await rows(page)
    .nth(3)
    .evaluate((row) => {
      const bar = document.querySelector('header');
      // The middle of the row, behind the middle of the bar.
      const box = row.getBoundingClientRect();
      window.scrollBy(0, box.top + box.height / 2 - 28);
      const at = row.getBoundingClientRect();
      return bar?.contains(document.elementFromPoint(at.left + 8, 28)) ?? false;
    });
  expect(topmostInBar).toBe(true);
});

for (const scheme of ['dark', 'light'] as const) {
  test(`is accessible, by keyboard and on a phone: ${scheme}`, async ({ page }) => {
    const account = await verifiedAccount();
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
      for (let steps = 0; steps < 12; steps += 1) {
        await page.keyboard.press('Tab');
        if (await target.evaluate((element) => element === document.activeElement)) return;
      }
      await expect(target).toBeFocused();
    };
    // The longest names, without a place to break.
    const [organizationName, workspaceName] = ['O'.repeat(100), 'W'.repeat(100)];
    const organization = await insertedOrganization({ member: account, name: organizationName });
    const up = main(page).getByRole('link', { name: organizationName });

    await openAs(page, account, `/organizations/${organization}`);
    await expect(link(page, 'New workspace')).toBeVisible();
    await check();
    await expectFingerSize(link(page, 'New workspace'));
    await tabTo(link(page, 'New workspace'));
    await page.keyboard.press('Enter');

    await expect(heading(page, 'New workspace')).toBeFocused();
    await tabTo(name(page));
    await page.keyboard.press('Enter');
    await expect(name(page)).toHaveAttribute('aria-invalid', 'true');
    await check();
    for (const target of [
      up,
      name(page),
      description(page),
      zone(page),
      button(page, 'Create workspace'),
    ])
      await expectFingerSize(target);
    await page.keyboard.type(workspaceName);
    await tabTo(button(page, 'Create workspace'));
    await page.keyboard.press('Space');

    await expect(heading(page, workspaceName)).toBeFocused();
    await check();
    await expectFingerSize(up);
    await tabTo(up);
    await page.keyboard.press('Enter');
    await expect(rows(page)).toHaveText([`${workspaceName}Pending`]);
    await check();
    // The whole row is the target of its link.
    await expectFingerSize(rows(page).first());
  });
}

// A refused list reads the workspace again, and gives up the read of it that is under way. Here the
// refusal comes when the page has that read's headers and not yet its body, so the answer the helper
// saw first never finishes.
test('waits for the read that the page asks in place of one it gave up', async ({ page }) => {
  const account = await verifiedAccount();
  const organization = await insertedOrganization({ member: account, name: 'Acme' });
  const id = await insertedWorkspace(organization, account, 'Design');
  await openAs(page, account, `/workspaces/${id}`);
  await expect(main(page).getByRole('heading', { name: 'No boards yet' })).toBeVisible();
  const path = `/api/workspaces/${id}`;
  await page.evaluate((slow) => {
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const read = Response.prototype.text;
    Response.prototype.text = async function (this: Response) {
      if (new URL(this.url).pathname === slow) await new Promise((done) => setTimeout(done, 500));
      return read.call(this);
    };
  }, path);
  const seen = Promise.withResolvers<undefined>();
  page.on('response', (response) => {
    if (new URL(response.url()).pathname === path) seen.resolve(undefined);
  });
  await page.route(`**${path}/boards`, async (route) => {
    await seen.promise;
    await refuse(route, 403, 'FORBIDDEN');
  });
  await comeBackAndRead(page, `**${path}`);
  await expect(page.getByRole('region', { name: 'Boards' }).getByRole('alert')).toBeVisible();
});
