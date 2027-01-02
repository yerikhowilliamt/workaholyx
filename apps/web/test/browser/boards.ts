// What the browser tests of a board share: a board with its people, cards written straight into the
// test database, and the changes that must raise the board's revision, which the real API makes.
import { type BrowserContext, expect, type Page } from '@playwright/test';
import { CLIENT_VERSION, CLIENT_VERSION_HEADER } from '@workaholyx/contracts';
import { databaseUrl, runPrefix } from '../../../api/test/integration/global-setup';
import {
  type CardChangeOverrides,
  type CardField,
  insertCard,
  insertCardAssignmentChange,
  insertCardChange,
  insertCardFieldChange,
  type ReplacementReason,
  insertCardDeletionRequest,
  insertDisputeCase,
  insertFinishedCard,
  type OutcomeKind,
} from '../../../api/test/support/fixtures';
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

/** A card at the end of its column, and its ID. It does not raise the board's revision. */
export async function insertedCard(
  boardId: string,
  assignee: Pick<Person, 'email'>,
  {
    title,
    status = 'TO_DO',
    dueAt = null,
    description = null,
    priority = 'NORMAL',
    reviewer,
    completedAt,
    outcome,
    finalAt,
  }: {
    title: string;
    status?: Status;
    dueAt?: Date | null;
    description?: string | null;
    priority?: 'HIGH' | 'NORMAL' | 'LOW';
    reviewer?: Pick<Person, 'email'>;
    /** For a `DONE` card; by default it was completed now. */
    completedAt?: Date;
    /** For a finished card; by default `FINAL`. */
    outcome?: OutcomeKind;
    /** When the dispute window of that outcome closes; by default as the outcome has it. */
    finalAt?: Date;
  },
): Promise<string> {
  return inDatabase(async (client) => {
    const userId = async ({ email }: Pick<Person, 'email'>) =>
      (await client.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [email])).rows[0]
        ?.id;
    const user = await userId(assignee);
    const { rows } = await client.query<{ workspace: string }>(
      'SELECT workspace_id AS workspace FROM boards WHERE id = $1',
      [boardId],
    );
    const workspace = rows[0]?.workspace;
    if (user === undefined || workspace === undefined) {
      throw new Error('The person or the board is not in the test database.');
    }
    const { cardId } =
      status === 'DONE' || status === 'CANCELLED'
        ? await insertFinishedCard(client, {
            boardId,
            workspaceId: workspace,
            userId: user,
            status,
            ...(outcome !== undefined && { outcome }),
          })
        : await insertCard(client, {
            boardId,
            status,
            assigneeUserId: user,
            createdByUserId: user,
          });
    await client.query(
      `UPDATE cards
          SET title = $2, due_at = $3, description = $4, priority = $5, reviewer_user_id = $6,
              effective_completed_at = coalesce($7, effective_completed_at)
        WHERE id = $1`,
      [
        cardId,
        title,
        dueAt,
        description,
        priority,
        reviewer === undefined ? null : await userId(reviewer),
        completedAt ?? null,
      ],
    );
    if (finalAt !== undefined) {
      await client.query(
        `UPDATE card_changes SET dispute_closes_at = $2
          WHERE id = (SELECT outcome_change_id FROM cards WHERE id = $1)`,
        [cardId, finalAt],
      );
    }
    return cardId;
  });
}

export interface Change {
  type: NonNullable<CardChangeOverrides['changeType']>;
  from?: Status;
  to?: Status;
  /** The work summary. */
  summary?: string;
  reason?: string;
  at?: Date;
  /** By default a week after `at`. */
  closesAt?: Date;
  finality?: NonNullable<CardChangeOverrides['finality']>;
  /** Before and after as they are stored: a value, or null for none. */
  fields?: [CardField, string | null, string | null][];
  replaced?: {
    role: 'ASSIGNEE' | 'REVIEWER';
    previous: Pick<Person, 'email'>;
    next: Pick<Person, 'email'>;
    why: ReplacementReason;
  }[];
}

/** Writes changes at the end of a card's history, oldest first. They change nothing of the card. */
export async function cardHistory(
  cardId: string,
  actor: Pick<Person, 'email'>,
  changes: readonly Change[],
): Promise<void> {
  await inDatabase(async (client) => {
    const userId = async ({ email }: Pick<Person, 'email'>) => {
      const { rows } = await client.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [
        email,
      ]);
      if (rows[0] === undefined) throw new Error('The person is not in the test database.');
      return rows[0].id;
    };
    const actorUserId = await userId(actor);
    for (const { type, from, to, summary, reason, at, closesAt, finality, ...rows } of changes) {
      const changeId = await insertCardChange(client, {
        cardId,
        actorUserId,
        changeType: type,
        fromStatus: from ?? null,
        toStatus: to ?? null,
        workSummary: summary ?? null,
        reason: reason ?? null,
        ...(at !== undefined && { persistedAt: at }),
        ...(closesAt !== undefined && { disputeClosesAt: closesAt }),
        ...(finality !== undefined && { finality }),
      });
      for (const [field, before, after] of rows.fields ?? []) {
        await insertCardFieldChange(client, {
          changeId,
          field,
          beforeValue: JSON.stringify(before),
          afterValue: JSON.stringify(after),
        });
      }
      for (const { role, previous, next, why } of rows.replaced ?? []) {
        await insertCardAssignmentChange(client, {
          changeId,
          role,
          previousUserId: await userId(previous),
          newUserId: await userId(next),
          reason: why,
        });
      }
    }
  });
}

/** An open case on the card: `MANUAL` is a dispute by hand, the other a conflict of two changes. */
export async function disputeCard(
  cardId: string,
  origin: 'MANUAL' | 'AUTOMATIC_CONFLICT',
): Promise<void> {
  await inDatabase(async (client) => {
    await insertDisputeCase(client, { cardId, origin });
  });
}

/** An active request to delete the card, which can run from `from` on. */
export async function requestDeletion(
  cardId: string,
  from: Date,
  status: 'PENDING' | 'PURGE_AUTHORIZED' = 'PENDING',
): Promise<void> {
  await inDatabase(async (client) => {
    const changeId = await insertCardChange(client, {
      cardId,
      changeType: 'DELETION_REQUESTED',
      disputeClosesAt: from,
    });
    await insertCardDeletionRequest(client, {
      cardId,
      changeId,
      status,
      ...(status === 'PURGE_AUTHORIZED' && { purgeAuthorizedAt: new Date() }),
    });
  });
}

/** What another person's change leaves in a card: a new title, and with `raise` a new version. */
export async function retitleCard(cardId: string, title: string, raise: boolean): Promise<void> {
  await inDatabase(async (client) => {
    await client.query('UPDATE cards SET title = $2, version = version + $3 WHERE id = $1', [
      cardId,
      title,
      raise ? 1 : 0,
    ]);
  });
}

/**
 * A card that asks for a revision, which only one in progress does. `asked` false takes the request
 * away again, as handing the work in does.
 */
export async function askRevision(cardId: string, asked = true): Promise<void> {
  await inDatabase(async (client) => {
    await client.query(
      `UPDATE cards SET status = 'IN_PROGRESS', revision_requested = $2 WHERE id = $1`,
      [cardId, asked],
    );
  });
}

/** Another person's move: the card goes to the end of another column. */
export async function moveCard(cardId: string, status: Status): Promise<void> {
  await inDatabase(async (client) => {
    await client.query(
      `UPDATE cards c SET status = $2, column_position = (
           SELECT COALESCE(MAX(column_position), 0) + 1 FROM cards
            WHERE board_id = c.board_id AND status = $2)
        WHERE id = $1`,
      [cardId, status],
    );
  });
}

/** Takes a card off the board, as cancelling it does. */
export async function cancelCard(cardId: string): Promise<void> {
  await inDatabase(async (client) => {
    const changeId = await insertCardChange(client, {
      cardId,
      changeType: 'CANCELLED',
      fromStatus: 'TO_DO',
      toStatus: 'CANCELLED',
      reason: 'Fixture',
    });
    await client.query(
      `UPDATE cards SET status = 'CANCELLED', outcome_change_id = $2 WHERE id = $1`,
      [cardId, changeId],
    );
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
