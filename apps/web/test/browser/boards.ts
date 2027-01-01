// What the browser tests of a board share: a board with its people, cards written straight into the
// test database, and the changes that must raise the board's revision, which the real API makes.
import { type BrowserContext, expect, type Page } from '@playwright/test';
import { CLIENT_VERSION, CLIENT_VERSION_HEADER } from '@workaholyx/contracts';
import { databaseUrl, runPrefix } from '../../../api/test/integration/global-setup';
import { insertCard, insertFinishedCard } from '../../../api/test/support/fixtures';
import { openSchemaSession, type SchemaSession } from '../../../api/test/support/schema';
import { uuidv7 } from '../../../api/src/common/ids/uuidv7';
import { type Account, verifiedAccount } from './accounts';
import {
  addToWorkspace,
  insertedBoard,
  insertedOrganization,
  insertedWorkspace,
  insertMembers,
  setStatusName,
  setWorkspace,
} from './organizations';
import { webOrigin } from './stack';

type Person = Pick<Account, 'name' | 'email'>;

const STATUSES = {
  TO_DO: 'To Do',
  IN_PROGRESS: 'In Progress',
  AWAITING_REVIEW: 'Awaiting Review',
  IN_REVIEW: 'In Review',
  DONE: 'Done',
  CANCELLED: 'Cancelled',
} as const;
type Status = keyof typeof STATUSES;

async function inDatabase<T>(work: (client: SchemaSession['client']) => Promise<T>): Promise<T> {
  const database = await openSchemaSession({ url: databaseUrl(`${runPrefix()}_web`) });
  try {
    return await work(database.client);
  } finally {
    await database.close();
  }
}

/**
 * The board "Q1 close" of the workspace "Design", in Jakarta, with the review on. `owner` owns the
 * workspace; `colleague` is a member of it who cannot sign in.
 */
export async function boardWithPeople({ reviewRequired = true } = {}) {
  const owner = await verifiedAccount('Olivia Owner');
  const organization = await insertedOrganization({ member: owner, name: 'Acme' });
  const workspace = await insertedWorkspace(organization, owner, 'Design');
  await setWorkspace(workspace, { timezone: 'Asia/Jakarta', reviewRequired });
  for (const [status, name] of Object.entries(STATUSES)) {
    await setStatusName(workspace, status, name);
  }
  const [colleague] = await insertMembers(organization, [{ name: 'Carl Colleague' }]);
  if (colleague === undefined) throw new Error('No member was inserted.');
  await addToWorkspace(organization, workspace, colleague);
  const board = await insertedBoard(workspace, owner, { name: 'Q1 close' });
  return { owner, colleague, organization, workspace, board, address: `/boards/${board}` };
}

/** From now, by the clock of this machine, which is also the server's. */
export const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000);

/** A card at the end of its column. It does not raise the board's revision. */
export async function insertedCard(
  boardId: string,
  assignee: Pick<Person, 'email'>,
  {
    title,
    status = 'TO_DO',
    dueAt = null,
  }: { title: string; status?: Status; dueAt?: Date | null },
): Promise<void> {
  await inDatabase(async (client) => {
    const { rows } = await client.query<{ user: string; workspace: string }>(
      `SELECT u.id AS user, b.workspace_id AS workspace
         FROM users u, boards b WHERE u.email = $1 AND b.id = $2`,
      [assignee.email, boardId],
    );
    const ids = rows[0];
    if (ids === undefined) throw new Error('The person or the board is not in the test database.');
    const { cardId } =
      status === 'DONE' || status === 'CANCELLED'
        ? await insertFinishedCard(client, {
            boardId,
            workspaceId: ids.workspace,
            userId: ids.user,
            status,
          })
        : await insertCard(client, {
            boardId,
            status,
            assigneeUserId: ids.user,
            createdByUserId: ids.user,
          });
    await client.query('UPDATE cards SET title = $2, due_at = $3 WHERE id = $1', [
      cardId,
      title,
      dueAt,
    ]);
  });
}

/** Creates a card through the API as the person of this browser, which raises the revision. */
export async function createdCard(
  context: BrowserContext,
  boardId: string,
  assignee: Pick<Person, 'email'>,
  title: string,
): Promise<void> {
  const assigneeUserId = await inDatabase(async (client) => {
    const { rows } = await client.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [
      assignee.email,
    ]);
    return rows[0]?.id;
  });
  const response = await context.request.post(`${webOrigin()}/api/boards/${boardId}/cards`, {
    headers: { [CLIENT_VERSION_HEADER]: String(CLIENT_VERSION), Origin: webOrigin() },
    data: { operationId: uuidv7(), title, assigneeUserId },
  });
  // A command with an operation ID answers 200.
  expect(response.status()).toBe(200);
}

/** The read of one board, as the web app asks for it. */
export const boardUrl = (boardId: string) => `**/api/boards/${boardId}`;

/** A column by the name its workspace gave it. */
export const column = (page: Page, name: string) =>
  page.getByRole('region', { name: 'Columns' }).getByRole('region', { name, exact: true });

export const card = (page: Page, title: string) =>
  page
    .getByRole('article')
    .filter({ has: page.getByRole('heading', { name: title, exact: true }) });
