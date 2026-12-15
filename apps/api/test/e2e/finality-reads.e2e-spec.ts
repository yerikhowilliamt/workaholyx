// The outcome and the finality a read shows: the detail and the board
// summary name the change that set a finished card's outcome with its finality and the instant its
// window closes, and the history gives every change its finality. Real PostgreSQL; the finality
// is moved by writing the change row, as the finalizer would.
import {
  boardSummarySchema,
  cardDetailSchema,
  cardHistoryItemSchema,
  type CardHistoryItem,
} from '@workaholyx/contracts';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import {
  as,
  fixtureClient,
  openClient,
  ownedWorkspace,
  recordSecret,
  setupGovernanceApp,
  testDb,
  uniqueBoardName,
  workspaceActorIn,
} from '../support/governance-app';
import { insertBoard, insertCardChange, setChangeWindow } from '../support/fixtures';

jest.setTimeout(30_000);

setupGovernanceApp();

/**
 * A finished card: the card and its outcome change commit together (ERD 5.2). A `DONE` card is
 * approved, a `CANCELLED` one cancelled.
 */
async function finishedCard(status: 'DONE' | 'CANCELLED') {
  const { workspaceId, owner } = await ownedWorkspace();
  const boardId = await insertBoard(fixtureClient(), {
    workspaceId,
    createdByUserId: owner.userId,
    name: uniqueBoardName(),
  });
  const cardId = uuidv7();
  const outcomeId = uuidv7();
  const client = await openClient();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO cards (id, board_id, workspace_id, title, status, column_position,
         effective_completed_at, assignee_user_id, created_by_user_id, outcome_change_id, updated_at)
       VALUES ($1, $2, $3, $4, $5, 1, $6, $7, $7, $8, now())`,
      [
        cardId,
        boardId,
        workspaceId,
        recordSecret(`Card ${uuidv7()}`),
        status,
        status === 'DONE' ? new Date() : null,
        owner.userId,
        outcomeId,
      ],
    );
    await insertCardChange(client, { cardId, sequence: 1, actorUserId: owner.userId });
    await insertCardChange(
      client,
      status === 'DONE'
        ? {
            id: outcomeId,
            cardId,
            sequence: 2,
            changeType: 'APPROVED',
            actorUserId: owner.userId,
            fromStatus: 'IN_REVIEW',
            toStatus: 'DONE',
          }
        : {
            id: outcomeId,
            cardId,
            sequence: 2,
            changeType: 'CANCELLED',
            actorUserId: owner.userId,
            fromStatus: 'TO_DO',
            toStatus: 'CANCELLED',
            reason: 'Fixture reason',
          },
    );
    await client.query('COMMIT');
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end();
  }
  const [closes] = await testDb().prisma.$queryRaw<{ at: Date }[]>`
    SELECT dispute_closes_at AS at FROM card_changes WHERE id = ${outcomeId}::uuid`;
  return { boardId, cardId, outcomeId, token: owner.token, closesAt: closes?.at ?? new Date(0) };
}

const detail = async (token: string, cardId: string) => {
  const response = await as(token).get(`/cards/${cardId}`);
  expect(response.status).toBe(200);
  return cardDetailSchema.parse((response.body as { data: unknown }).data);
};

const summaryCard = async (token: string, boardId: string, cardId: string) => {
  const response = await as(token).get(`/boards/${boardId}`);
  expect(response.status).toBe(200);
  const summary = boardSummarySchema.parse((response.body as { data: unknown }).data);
  const card = summary.columns.flatMap((column) => column.cards).find(({ id }) => id === cardId);
  if (card === undefined) throw new Error('The card is not in the summary.');
  return card;
};

const history = async (token: string, cardId: string): Promise<CardHistoryItem[]> => {
  const response = await as(token).get(`/cards/${cardId}/changes`);
  expect(response.status).toBe(200);
  return (response.body as { data: unknown[] }).data.map((item) =>
    cardHistoryItemSchema.parse(item),
  );
};

describe.each(['DONE', 'CANCELLED'] as const)('the outcome of a %s card', (status) => {
  it('is named by the detail and the summary with the finality and the close of its window', async () => {
    const card = await finishedCard(status);
    const expected = {
      changeId: card.outcomeId,
      finality: 'OPEN',
      finalAt: card.closesAt.toISOString(),
    };

    expect((await detail(card.token, card.cardId)).outcome).toEqual(expected);
    expect((await summaryCard(card.token, card.boardId, card.cardId)).outcome).toEqual(expected);

    await setChangeWindow(fixtureClient(), card.outcomeId, { finality: 'FINAL' });
    expect((await detail(card.token, card.cardId)).outcome).toMatchObject({ finality: 'FINAL' });
    expect((await summaryCard(card.token, card.boardId, card.cardId)).outcome).toMatchObject({
      finality: 'FINAL',
    });
  });

  it('is shown for the outcome change only: the history gives every change its finality', async () => {
    const card = await finishedCard(status);
    await setChangeWindow(fixtureClient(), card.outcomeId, { finality: 'FINAL' });

    const items = await history(card.token, card.cardId);

    expect(items.map(({ finality }) => finality)).toEqual(['OPEN', 'FINAL']);
    expect(items[1]?.id).toBe(card.outcomeId);
  });
});

describe('a card that is not finished', () => {
  it('has no outcome in the detail or the summary', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    await fixtureClient().query(
      'UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1',
      [owner.workspaceEpisodeId],
    );
    const boardId = await insertBoard(fixtureClient(), {
      workspaceId,
      createdByUserId: owner.userId,
      name: uniqueBoardName(),
    });
    const assignee = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
    const created = await as(owner.token)
      .post(`/boards/${boardId}/cards`)
      .send({
        operationId: uuidv7(),
        title: recordSecret(`Card ${uuidv7()}`),
        assigneeUserId: assignee.userId,
        reviewerUserId: owner.userId,
      });
    expect(created.status).toBe(200);
    const cardId = (created.body as { data: { cardId: string } }).data.cardId;

    expect((await detail(owner.token, cardId)).outcome).toBeNull();
    expect((await summaryCard(owner.token, boardId, cardId)).outcome).toBeNull();
  });
});
