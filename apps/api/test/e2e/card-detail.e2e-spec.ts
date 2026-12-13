// The card detail through HTTP on real PostgreSQL: `GET /cards/:cardId`. Every reader of the
// card's workspace reads it (FR-10), an Organization Owner without a workspace episode included
// (AC-36); it takes no lock and writes nothing. The card is addressed by its ID alone: its
// workspace and organization come from the stored rows (System Design §4.2).
import { type CardDetail, cardDetailSchema, successEnvelopeSchema } from '@workaholyx/contracts';
import type { Response } from 'supertest';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { insertBoard, insertWorkspaceMembership } from '../support/fixtures';
import {
  account,
  api,
  as,
  expectError,
  expectFields,
  fixtureClient,
  ownedWorkspace,
  recordSecret,
  setupGovernanceApp,
  testDb,
  uniqueBoardName,
  WORKSPACE_ACTOR_STATES,
  type WorkspaceActorState,
  workspaceActorIn,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

const detailEnvelope = successEnvelopeSchema(cardDetailSchema);

function expectDetail(response: Response): CardDetail {
  expect(response.status).toBe(200);
  const parsed = detailEnvelope.parse(response.body);
  expect(parsed).toMatchObject({ errors: null, code: 'OK', status: 200 });
  return parsed.data;
}

/** A card created through the command by an eligible Workspace Owner, assigned to a member. */
async function createdCard() {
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
  const title = recordSecret(`Card ${uuidv7()}`);
  const response = await as(owner.token).post(`/boards/${boardId}/cards`).send({
    operationId: uuidv7(),
    title,
    assigneeUserId: assignee.userId,
    reviewerUserId: owner.userId,
    dueAt: '2026-12-24T17:00:00+07:00',
    priority: 'LOW',
  });
  expect(response.status).toBe(200);
  const { cardId } = (response.body as { data: { cardId: string } }).data;
  return { organizationId, workspaceId, boardId, owner, assignee, title, cardId };
}

/** Every row the read could touch, with its row version. */
async function storedState(cardId: string): Promise<unknown[]> {
  return testDb().prisma.$queryRaw<unknown[]>`
    SELECT to_jsonb(c) AS card, c.xmin::text AS version,
           (SELECT b.xmin::text FROM boards b WHERE b.id = c.board_id) AS board
      FROM cards c WHERE c.id = ${cardId}::uuid`;
}

describe('GET /cards/:cardId', () => {
  it('answers every field of the card, its creation time from the CREATED change and no hold', async () => {
    const card = await createdCard();
    const detail = expectDetail(await as(card.owner.token).get(`/cards/${card.cardId}`));
    const [names] = await testDb().prisma.$queryRaw<{ assignee: string; reviewer: string }[]>`
      SELECT a.name AS assignee, r.name AS reviewer FROM users a, users r
       WHERE a.id = ${card.assignee.userId}::uuid AND r.id = ${card.owner.userId}::uuid`;
    const [created] = await testDb().prisma.$queryRaw<{ at: Date }[]>`
      SELECT persisted_at AS at FROM card_changes
       WHERE card_id = ${card.cardId}::uuid AND change_type = 'CREATED'`;
    expect(detail).toEqual({
      id: card.cardId,
      boardId: card.boardId,
      workspaceId: card.workspaceId,
      title: card.title,
      description: null,
      status: 'TO_DO',
      priority: 'LOW',
      dueAt: '2026-12-24T10:00:00.000Z',
      assignee: { id: card.assignee.userId, name: names?.assignee },
      reviewer: { id: card.owner.userId, name: names?.reviewer },
      revisionRequested: false,
      columnPosition: 0,
      version: 0,
      // Its signed content is proven in context-ref.e2e-spec.ts.
      contextRef: expect.any(String) as unknown,
      firstStartedAt: null,
      effectiveCompletedAt: null,
      createdAt: created?.at.toISOString(),
      heldRoles: [],
      openCase: null,
      outcome: null,
      deletion: null,
      boardStatus: 'ACTIVE',
      attachments: [],
    });
  });

  it('answers the stored description, and a card without a reviewer where review is not required', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    await fixtureClient().query('UPDATE workspaces SET review_required = false WHERE id = $1', [
      workspaceId,
    ]);
    const boardId = await insertBoard(fixtureClient(), {
      workspaceId,
      createdByUserId: owner.userId,
      name: uniqueBoardName(),
    });
    const assignee = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
    const description = recordSecret(`Outcome ${uuidv7()}`);
    const response = await as(owner.token)
      .post(`/boards/${boardId}/cards`)
      .send({
        operationId: uuidv7(),
        title: recordSecret(`Card ${uuidv7()}`),
        description,
        assigneeUserId: assignee.userId,
      });
    expect(response.status).toBe(200);
    const { cardId } = (response.body as { data: { cardId: string } }).data;
    const detail = expectDetail(await as(owner.token).get(`/cards/${cardId}`));
    expect(detail).toMatchObject({
      description,
      reviewer: null,
      dueAt: null,
      priority: 'NORMAL',
      assignee: { id: assignee.userId },
    });
  });

  it('answers the status of an archived board', async () => {
    const card = await createdCard();
    await fixtureClient().query(
      `UPDATE boards SET status = 'ARCHIVED', archived_at = now(), archived_by_user_id = $2
        WHERE id = $1`,
      [card.boardId, card.owner.userId],
    );
    expect(expectDetail(await as(card.owner.token).get(`/cards/${card.cardId}`)).boardStatus).toBe(
      'ARCHIVED',
    );
  });

  // The matrix of the card routes, row "Read a card".
  const READ: Record<WorkspaceActorState, [number, string]> = {
    none: [404, 'NOT_FOUND'],
    'organization member': [404, 'NOT_FOUND'],
    'deactivated organization member': [404, 'NOT_FOUND'],
    'ended in workspace': [404, 'NOT_FOUND'],
    'deactivated in workspace': [403, 'FORBIDDEN'],
    'deactivated in organization': [403, 'FORBIDDEN'],
    'workspace member': [200, 'OK'],
    'workspace owner': [200, 'OK'],
    'organization owner': [200, 'OK'],
    'other workspace owner': [404, 'NOT_FOUND'],
  };

  it.each(WORKSPACE_ACTOR_STATES)(
    'answers a caller who is %s as the matrix says, and writes nothing',
    async (state) => {
      const card = await createdCard();
      const caller = await workspaceActorIn(card.workspaceId, card.organizationId, state);
      const before = await storedState(card.cardId);
      const response = await as(caller.token).get(`/cards/${card.cardId}`);
      const [status, code] = READ[state];
      if (code === 'OK') expect(expectDetail(response).id).toBe(card.cardId);
      else expectError(response, code as 'NOT_FOUND' | 'FORBIDDEN', status);
      expect(await storedState(card.cardId)).toEqual(before);
    },
  );

  it('answers 404 for a card of another organization, even to its owner elsewhere', async () => {
    const card = await createdCard();
    const other = await createdCard();
    expectError(await as(other.owner.token).get(`/cards/${card.cardId}`), 'NOT_FOUND', 404);
  });

  it('answers 404 for an unknown card and a field path for a malformed ID', async () => {
    const card = await createdCard();
    expectError(await as(card.owner.token).get(`/cards/${uuidv7()}`), 'NOT_FOUND', 404);
    expectFields(await as(card.owner.token).get('/cards/card'), ['params.cardId']);
  });

  it('answers an Organization Owner whose workspace episode is DEACTIVATED, by the organization grant', async () => {
    const card = await createdCard();
    const caller = await workspaceActorIn(
      card.workspaceId,
      card.organizationId,
      'organization owner',
    );
    await insertWorkspaceMembership(fixtureClient(), {
      workspaceId: card.workspaceId,
      organizationId: card.organizationId,
      userId: caller.userId,
      organizationMembershipId: caller.episodeId ?? undefined,
      role: 'OWNER',
      status: 'DEACTIVATED',
      deactivatedAt: new Date('2026-11-15T00:00:00.000Z'),
    });
    expect(expectDetail(await as(caller.token).get(`/cards/${card.cardId}`)).id).toBe(card.cardId);
  });

  it('answers 401 without a session and 403 EMAIL_NOT_VERIFIED for an unverified account', async () => {
    const card = await createdCard();
    expectError(await api().get(`/cards/${card.cardId}`), 'UNAUTHENTICATED', 401);
    const unverified = await account();
    expectError(await as(unverified.token).get(`/cards/${card.cardId}`), 'EMAIL_NOT_VERIFIED', 403);
  });
});
