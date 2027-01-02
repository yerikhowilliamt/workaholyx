// What the browser tests of an organization share: its pages, held and refused answers, and
// organizations written straight into the test database: other people's, many at once, and changes
// made by somebody else.
import { randomBytes } from 'node:crypto';
import {
  type Browser,
  type BrowserContext,
  expect,
  type Page,
  type Request,
  type Route,
} from '@playwright/test';
import { CLIENT_VERSION, CLIENT_VERSION_HEADER } from '@workaholyx/contracts';
import { databaseUrl, runPrefix } from '../../../api/test/integration/global-setup';
import {
  insertBoard,
  insertOrganization,
  insertOrganizationMembership,
  insertUser,
  insertWorkspace,
  insertWorkspaceMembership,
  type Role,
} from '../../../api/test/support/fixtures';
import { openSchemaSession, type SchemaSession } from '../../../api/test/support/schema';
import { uuidv7 } from '../../../api/src/common/ids/uuidv7';
import { type Account, clientAddress } from './accounts';
import { sessionOf } from './google-stand-in';
import { recorded, webOrigin } from './stack';

export const LIST = '**/api/organizations';
export const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
export const link = (page: Page, name: string) => page.getByRole('link', { name, exact: true });
export const heading = (page: Page, name: string) =>
  page.getByRole('heading', { name, level: 1, exact: true });
export const main = (page: Page) => page.getByRole('main');

export async function open(page: Page, path: string): Promise<void> {
  await page.goto(`${webOrigin()}${path}`);
}

/** Opens a page as this person, whose session is new. */
export async function openAs(page: Page, account: Account, path: string): Promise<void> {
  await sessionOf(page.context(), account);
  await open(page, path);
  // Not by role: a modal panel that the address opens hides the menu from roles, and can be first.
  await expect(page.locator('[aria-label^="Account menu, "]')).toBeVisible();
}

/** The person comes back to the tab: it is hidden, then visible again. */
export async function comeBack(page: Page): Promise<void> {
  await page.evaluate(() => {
    for (const state of ['hidden', 'visible']) {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    }
  });
}

/** Comes back to the tab, and waits until the page has dealt with what it then read at `url`. */
export async function comeBackAndRead(page: Page, url: string): Promise<void> {
  const sent: Request[] = [];
  const over = new Set<Request>();
  const note = (request: Request) => sent.push(request);
  const end = (request: Request) => over.add(request);
  page.on('request', note);
  page.on('requestfinished', end);
  page.on('requestfailed', end);
  // The page sends no second request while it still deals with the first answer, so the second round
  // starts only after that.
  for (let round = 0; round < 2; round += 1) {
    sent.length = 0;
    let read: Request | undefined;
    const asked = page.waitForRequest(url).then((request) => {
      read = request;
    });
    await expect
      .poll(async () => {
        if (read === undefined) await comeBack(page);
        return read !== undefined;
      })
      .toBe(true);
    await asked;
    // Not the answer's finished(): it never settles for a read the page gave up after its headers,
    // which it does when it asks again in its place. That later read is the one to wait for.
    await expect
      .poll(() => {
        const reads = sent.filter((request) => request.url() === read?.url());
        return reads.every((request) => over.has(request)) && reads.at(-1)?.failure() === null;
      })
      .toBe(true);
  }
  page.off('request', note);
  page.off('requestfinished', end);
  page.off('requestfailed', end);
}

/**
 * Holds the next create request to `url`, before the API has seen it, until `end` says how it ends.
 */
export async function holdCreate(page: Page, url = LIST) {
  const arrived = Promise.withResolvers<undefined>();
  const ending = Promise.withResolvers<(route: Route) => Promise<void>>();
  let held = false;
  await page.route(url, async (route) => {
    if (held || route.request().method() !== 'POST') return route.fallback();
    held = true;
    arrived.resolve(undefined);
    const end = await ending.promise;
    await end(route);
  });
  return { arrived: arrived.promise, end: ending.resolve };
}

/**
 * Resolves when the page has had the answer of the next create request and has read the list again.
 * Call before that request is ended, and once a list on the screen has loaded: a first read still
 * under way is not asked for again. A read asked for before the answer does not count, because a
 * page reads the list when it opens too.
 */
export function createEnded(page: Page, list = '/api/organizations') {
  const isList = (url: string) => new URL(url).pathname === list;
  const later = new WeakSet<Request>();
  let answered = false;
  page.on('response', (response) => {
    answered ||= response.request().method() === 'POST' && isList(response.url());
  });
  page.on('request', (request) => {
    if (answered) later.add(request);
  });
  return page.waitForResponse(
    (response) => response.request().method() === 'GET' && later.has(response.request()),
  );
}

/** The requests the API received from the web app while `steps` ran, as `<method> <path>`. */
export async function received(steps: () => Promise<void>): Promise<string[]> {
  const before = (await recorded()).length;
  await steps();
  return (await recorded())
    .slice(before)
    .map(({ method, path }) => `${method} ${path.split('?')[0] ?? ''}`);
}

export const changes = (requests: string[]) =>
  requests.filter((request) => !request.startsWith('GET '));

/** Holds the answer the API has given, until the function it returns is called. */
export async function holdAnswer(page: Page, url: string, method: string) {
  const [arrived, released, done] = [
    Promise.withResolvers<undefined>(),
    Promise.withResolvers<undefined>(),
    Promise.withResolvers<undefined>(),
  ];
  let held = false;
  await page.route(url, async (route) => {
    if (held || route.request().method() !== method) {
      await route.fallback();
      return;
    }
    held = true;
    const response = await route.fetch();
    arrived.resolve(undefined);
    await released.promise;
    // The page can have cancelled the request by then.
    await route.fulfill({ response }).catch(() => undefined);
    done.resolve(undefined);
  });
  return {
    arrived: arrived.promise,
    release: async () => {
      released.resolve(undefined);
      await done.promise;
    },
  };
}

export function refuse(route: Route, status: number, code: string, field: string | null = null) {
  const errors = [{ code, field, message: "the API's own text" }];
  return route.fulfill({ status, json: { data: null, errors, code, status } });
}

async function inDatabase<T>(work: (client: SchemaSession['client']) => Promise<T>): Promise<T> {
  const database = await openSchemaSession({ url: databaseUrl(`${runPrefix()}_web`) });
  try {
    return await work(database.client);
  } finally {
    await database.close();
  }
}

type Person = Pick<Account, 'name' | 'email'>;

async function userId(
  client: SchemaSession['client'],
  { email }: Pick<Account, 'email'>,
): Promise<string> {
  const { rows } = await client.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [
    email,
  ]);
  if (rows[0] === undefined) throw new Error('The account is not in the test database.');
  return rows[0].id;
}

/** An organization with `member` in it, and its ID. Unless they own it, somebody else does. */
export async function insertedOrganization({
  member,
  role = 'OWNER',
  ...organization
}: {
  member: Account;
  role?: Role;
  name: string;
  description?: string;
}): Promise<string> {
  return inDatabase(async (client) => {
    const id = await insertOrganization(client, organization);
    if (role !== 'OWNER') {
      await insertOrganizationMembership(client, { organizationId: id, role: 'OWNER' });
    }
    await insertOrganizationMembership(client, {
      organizationId: id,
      userId: await userId(client, member),
      role,
    });
    return id;
  });
}

/** Organizations of `member`, joined one second apart in the order of `names`, and their IDs. */
export async function insertOrganizations(member: Account, names: string[]): Promise<string[]> {
  return inDatabase(async (client) => {
    const ids: string[] = [];
    const owner = await userId(client, member);
    const start = Date.now() - names.length * 1000;
    for (const [index, name] of names.entries()) {
      const id = await insertOrganization(client, { createdByUserId: owner, name });
      ids.push(id);
      await insertOrganizationMembership(client, {
        organizationId: id,
        userId: owner,
        role: 'OWNER',
        joinedAt: new Date(start + index * 1000),
      });
    }
    return ids;
  });
}

export type Access = 'ACTIVE' | 'DEACTIVATED' | 'ENDED';

/** What another owner does to a member. */
export async function setAccess(
  organizationId: string,
  member: Person,
  access: Access,
): Promise<void> {
  await inDatabase(async (client) => {
    await client.query(
      `UPDATE organization_memberships
          SET status = $3::membership_status,
              deactivated_at = CASE WHEN $3 = 'DEACTIVATED' THEN now() END,
              end_reason = CASE WHEN $3 = 'ENDED' THEN 'REMOVED'::membership_end_reason END,
              ended_at = CASE WHEN $3 = 'ENDED' THEN now() END
        WHERE organization_id = $1 AND user_id = $2`,
      [organizationId, await userId(client, member), access],
    );
  });
}

/** Makes an account a member of an organization that exists. */
export async function addToOrganization(
  organizationId: string,
  member: Person,
  role: Role = 'MEMBER',
): Promise<void> {
  await inDatabase(async (client) => {
    await insertOrganizationMembership(client, {
      organizationId,
      userId: await userId(client, member),
      role,
    });
  });
}

/** What another owner of a workspace does: chooses a member as a reviewer, or no longer. */
export async function setReviewer(
  workspaceId: string,
  member: Person,
  eligible: boolean,
): Promise<void> {
  await inDatabase(async (client) => {
    await client.query(
      `UPDATE workspace_memberships SET reviewer_eligible = $3
        WHERE workspace_id = $1 AND user_id = $2`,
      [workspaceId, await userId(client, member), eligible],
    );
  });
}

/** What an owner of a workspace does to a member of it. */
export async function deactivateInWorkspace(workspaceId: string, member: Person): Promise<void> {
  await inDatabase(async (client) => {
    await client.query(
      `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now()
        WHERE workspace_id = $1 AND user_id = $2`,
      [workspaceId, await userId(client, member)],
    );
  });
}

/** What another owner writes into the settings. */
export async function setDescription(organizationId: string, description: string): Promise<void> {
  await inDatabase(async (client) => {
    await client.query('UPDATE organizations SET description = $2 WHERE id = $1', [
      organizationId,
      description,
    ]);
  });
}

export async function setName(organizationId: string, name: string): Promise<void> {
  await inDatabase(async (client) => {
    await client.query('UPDATE organizations SET name = $2 WHERE id = $1', [organizationId, name]);
  });
}

/**
 * A workspace of the organization, and its ID. With `owner`, who is in the organization, it is
 * active; without one it is pending and has no member, as a new workspace is.
 */
export async function insertedWorkspace(
  organizationId: string,
  owner?: Person,
  name?: string,
): Promise<string> {
  const id = await inDatabase(async (client) => {
    const workspaceId = await insertWorkspace(client, {
      organizationId,
      ...(owner !== undefined && { status: 'ACTIVE', activatedAt: new Date() }),
      ...(name !== undefined && { name }),
    });
    // The API creates a workspace with a name for every card status, and the web expects them.
    await client.query(
      `INSERT INTO workspace_status_labels (workspace_id, status, display_name)
       SELECT $1, s, initcap(s::text) FROM unnest(enum_range(NULL::card_status)) AS s`,
      [workspaceId],
    );
    return workspaceId;
  });
  if (owner !== undefined) await addToWorkspace(organizationId, id, owner, 'OWNER');
  return id;
}

/** Makes a person of the organization a member of one of its workspaces. */
export async function addToWorkspace(
  organizationId: string,
  workspaceId: string,
  member: Person,
  role: Role = 'MEMBER',
  status: 'ACTIVE' | 'DEACTIVATED' = 'ACTIVE',
): Promise<void> {
  await inDatabase(async (client) => {
    const user = await userId(client, member);
    const { rows } = await client.query<{ id: string }>(
      'SELECT id FROM organization_memberships WHERE organization_id = $1 AND user_id = $2',
      [organizationId, user],
    );
    await insertWorkspaceMembership(client, {
      organizationId,
      workspaceId,
      userId: user,
      organizationMembershipId: rows[0]?.id,
      role,
      status,
      deactivatedAt: status === 'DEACTIVATED' ? new Date() : null,
    });
  });
}

/** A board of the workspace, as `creator` would have made it, and its ID. */
export async function insertedBoard(
  workspaceId: string,
  creator: Pick<Account, 'email'>,
  { name, description = null }: { name: string; description?: string | null },
): Promise<string> {
  return inDatabase(async (client) =>
    insertBoard(client, {
      workspaceId,
      createdByUserId: await userId(client, creator),
      name,
      description,
    }),
  );
}

/** What another owner does: archives a board, for which the web has no control yet. */
export async function archiveBoard(boardId: string, by: Pick<Account, 'email'>): Promise<void> {
  await inDatabase(async (client) => {
    await client.query(
      `UPDATE boards SET status = 'ARCHIVED', archived_at = now(), archived_by_user_id = $2
        WHERE id = $1`,
      [boardId, await userId(client, by)],
    );
  });
}

/** The boards the API has stored for the workspace, the oldest first. */
export async function boardsOf(
  workspaceId: string,
): Promise<{ name: string; description: string | null }[]> {
  return inDatabase(async (client) => {
    const { rows } = await client.query<{ name: string; description: string | null }>(
      'SELECT name, description FROM boards WHERE workspace_id = $1 ORDER BY id',
      [workspaceId],
    );
    return rows;
  });
}

/** A direct call to the API with the session of this browser. */
function post(context: BrowserContext, path: string, data?: object) {
  return context.request.post(`${webOrigin()}/api${path}`, {
    headers: { [CLIENT_VERSION_HEADER]: String(CLIENT_VERSION), Origin: webOrigin() },
    ...(data !== undefined && { data }),
  });
}

/** What another owner of a workspace changes in its settings. */
export async function setWorkspace(
  workspaceId: string,
  {
    name,
    description,
    timezone,
    reviewRequired,
  }: Partial<Record<'name' | 'description' | 'timezone', string>> & {
    reviewRequired?: boolean;
  },
): Promise<void> {
  await inDatabase(async (client) => {
    await client.query(
      `UPDATE workspaces
          SET name = coalesce($2, name), timezone = coalesce($3, timezone),
              review_required = coalesce($4, review_required),
              description = coalesce($5, description)
        WHERE id = $1`,
      [workspaceId, name ?? null, timezone ?? null, reviewRequired ?? null, description ?? null],
    );
  });
}

export async function setStatusName(
  workspaceId: string,
  status: string,
  name: string,
): Promise<void> {
  await inDatabase(async (client) => {
    await client.query(
      `UPDATE workspace_status_labels SET display_name = $3
        WHERE workspace_id = $1 AND status = $2`,
      [workspaceId, status, name],
    );
  });
}

/** The first card of a workspace, with its board, made as the person of this browser. */
export async function createCard(
  context: BrowserContext,
  workspaceId: string,
  assignee: Person,
  reviewer?: Person,
): Promise<void> {
  const [assigneeUserId, reviewerUserId] = await inDatabase(async (client) => [
    await userId(client, assignee),
    reviewer && (await userId(client, reviewer)),
  ]);
  const board = await post(context, `/workspaces/${workspaceId}/boards`, { name: 'Board' });
  expect(board.status()).toBe(201);
  const { id } = ((await board.json()) as { data: { id: string } }).data;
  const card = await post(context, `/boards/${id}/cards`, {
    operationId: uuidv7(),
    title: 'First',
    assigneeUserId,
    ...(reviewerUserId !== undefined && { reviewerUserId }),
  });
  // A command with an operation ID answers 200.
  expect(card.status()).toBe(200);
}

/** The routes of an organization's or a workspace's invitations start with this. */
export type InvitationScope = `/organizations/${string}` | `/workspaces/${string}`;

/** Invites `email` as the person of this browser, and returns the invitation's ID. */
export async function invite(
  context: BrowserContext,
  scope: InvitationScope,
  email: string,
  role: Role = 'MEMBER',
): Promise<string> {
  const response = await post(context, `${scope}/invitations`, { email, role });
  expect(response.status()).toBe(201);
  return ((await response.json()) as { data: { id: string } }).data.id;
}

/** What another owner does: cancels an invitation. */
export async function cancelInvitation(
  context: BrowserContext,
  scope: InvitationScope,
  id: string,
): Promise<void> {
  expect((await post(context, `${scope}/invitations/${id}/cancel`)).status()).toBe(200);
}

/** Uses an emailed token as `account`, in a browser of their own, and returns the status. */
export async function accept(browser: Browser, account: Account, token: string): Promise<number> {
  const context = await browser.newContext({
    extraHTTPHeaders: { 'X-Forwarded-For': clientAddress() },
  });
  try {
    await sessionOf(context, account);
    return (await post(context, '/invitations/accept', { token })).status();
  } finally {
    await context.close();
  }
}

/** Moves the expiry of the invitation to this address; a time in the past ends it. */
export async function setInvitationExpiry(
  organizationId: string,
  email: string,
  expiresAt: Date,
): Promise<void> {
  await inDatabase(async (client) => {
    const { rowCount } = await client.query(
      `UPDATE invitations SET created_at = $3::timestamptz - interval '7 days', expires_at = $3
        WHERE organization_id = $1 AND email = $2 AND status = 'PENDING'`,
      [organizationId, email, expiresAt],
    );
    expect(rowCount).toBe(1);
  });
}

/**
 * Members of an organization in this order, who cannot sign in. Unless `joinedAt` says otherwise,
 * they joined before now, one second apart.
 */
export async function insertMembers(
  organizationId: string,
  members: readonly {
    name: string;
    email?: string;
    role?: Role;
    status?: 'ACTIVE' | 'DEACTIVATED';
    joinedAt?: Date;
  }[],
): Promise<Person[]> {
  return inDatabase(async (client) => {
    const people: Person[] = [];
    const start = Date.now() - (members.length + 60) * 1000;
    for (const [
      index,
      { name, role, status = 'ACTIVE', joinedAt, ...member },
    ] of members.entries()) {
      const email = member.email ?? `member-${randomBytes(8).toString('hex')}@workaholyx.invalid`;
      await insertOrganizationMembership(client, {
        organizationId,
        userId: await insertUser(client, { name, email }),
        role: role ?? 'MEMBER',
        status,
        deactivatedAt: status === 'DEACTIVATED' ? new Date() : null,
        joinedAt: joinedAt ?? new Date(start + index * 1000),
      });
      people.push({ name, email });
    }
    return people;
  });
}
