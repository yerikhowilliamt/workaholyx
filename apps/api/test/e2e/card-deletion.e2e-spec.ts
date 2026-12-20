// The deletion request of FR-33 (System Design §5.2) on real PostgreSQL: who may ask, which card
// may be asked for, how a start that committed meanwhile is classified, what the request writes,
// which commands a pending request holds and which stay open, and what the reads show. The purge
// authorization and what follows it are in deletion-authorization.e2e-spec.ts.
import { uuidv7 } from '../../src/common/ids/uuidv7';
import {
  account,
  api,
  as,
  expectError,
  expectFields,
  expectRecorded,
  fixtureClient,
  ownedWorkspace,
  setupGovernanceApp,
  testDb,
} from '../support/governance-app';
import {
  authorizePurge,
  bodyFor,
  boardRevisionOfCard,
  codeOf,
  COMMENTS,
  dataOf,
  type DeletionScene,
  deletionScene,
  disputeTheRequest,
  HELD,
  preparedCard,
  requestDeletion,
  requestOf,
  versionOf,
} from '../support/deletion-scene';
import { insertCardChange, insertDisputeCase, insertDisputeDecision } from '../support/fixtures';

jest.setTimeout(60_000);

setupGovernanceApp();

let s: DeletionScene;
beforeAll(async () => {
  s = await deletionScene();
});

const jobsOf = async (type: string) =>
  testDb().prisma.$queryRaw<{ payload: unknown }[]>`
    SELECT payload FROM jobs WHERE type = ${type}::job_type`;

describe('who may ask (FR-33)', () => {
  it('lets a Workspace Owner ask, the one who made the card or another', async () => {
    const first = await preparedCard(s);
    expect((await requestDeletion(s, first.cardId, s.owner)).status).toBe(200);
    const second = await preparedCard(s);
    expect((await requestDeletion(s, second.cardId, s.otherOwner)).status).toBe(200);
  });

  it('refuses the assignee, the reviewer and an Organization Owner without a workspace episode', async () => {
    const { cardId } = await preparedCard(s);
    for (const actor of [s.assignee, s.reviewer, s.organizationOwner]) {
      expectError(await requestDeletion(s, cardId, actor), 'FORBIDDEN', 403);
    }
    expect(await requestCount(cardId)).toBe(0);
  });

  it('answers 404 to a person who cannot read the workspace, 401 to nobody, 403 EMAIL_NOT_VERIFIED and 400 for a malformed card ID', async () => {
    const { cardId } = await preparedCard(s);
    const stranger = (await ownedWorkspace()).owner;
    expectError(await requestDeletion(s, cardId, stranger), 'NOT_FOUND', 404);
    const response = await api()
      .post(`/cards/${cardId}/request-deletion`)
      .send(await bodyFor(s.owner, cardId));
    expectError(response, 'UNAUTHENTICATED', 401);
    expectError(await requestDeletion(s, cardId, await account()), 'EMAIL_NOT_VERIFIED', 403);
    expectFields(
      await as(s.owner.token)
        .post('/cards/not-an-id/request-deletion')
        .send(await bodyFor(s.owner, cardId)),
      ['params.cardId'],
    );
    expect(await requestCount(cardId)).toBe(0);
  });

  it('refuses a body that is not exactly the command shape, with the field path', async () => {
    const { cardId } = await preparedCard(s);
    const without = Object.fromEntries(
      Object.entries(await bodyFor(s.owner, cardId)).filter(([key]) => key !== 'contextRef'),
    );
    expectFields(await as(s.owner.token).post(`/cards/${cardId}/request-deletion`).send(without), [
      'body.contextRef',
    ]);
    expectFields(
      await as(s.owner.token)
        .post(`/cards/${cardId}/request-deletion`)
        .send({ ...(await bodyFor(s.owner, cardId)), reason: 'x' }),
      ['body.reason'],
    );
  });
});

const requestCount = async (cardId: string): Promise<number> => {
  const [row] = await testDb().prisma.$queryRaw<{ n: number }[]>`
    SELECT count(*)::integer AS n FROM card_deletion_requests WHERE card_id = ${cardId}::uuid`;
  return row?.n ?? 0;
};

describe('which card may be asked for (FR-33)', () => {
  it('refuses a card that was started', async () => {
    const card = await preparedCard(s);
    expect((await HELD.start(s, card)).status).toBe(200);
    expectError(await requestDeletion(s, card.cardId), 'DELETION_NOT_ALLOWED', 409);
    expect(await requestCount(card.cardId)).toBe(0);
  });

  it('refuses a card back in To Do that was started once', async () => {
    const { cardId } = await preparedCard(s);
    await fixtureClient().query('UPDATE cards SET first_started_at = now() WHERE id = $1', [
      cardId,
    ]);
    expectError(await requestDeletion(s, cardId), 'DELETION_NOT_ALLOWED', 409);
    expect(await requestCount(cardId)).toBe(0);
  });

  it('refuses a cancelled card', async () => {
    const card = await preparedCard(s);
    expect((await HELD.cancel(s, card)).status).toBe(200);
    expectError(await requestDeletion(s, card.cardId), 'DELETION_NOT_ALLOWED', 409);
  });

  it('refuses a card of an archived board', async () => {
    const card = await preparedCard(s);
    await fixtureClient().query(
      `UPDATE boards SET status = 'ARCHIVED', archived_at = now(), archived_by_user_id = $2
        WHERE id = $1`,
      [s.boardId, s.owner.userId],
    );
    expectError(await requestDeletion(s, card.cardId), 'BOARD_ARCHIVED', 409);
    await fixtureClient().query(
      `UPDATE boards SET status = 'ACTIVE', archived_at = NULL, archived_by_user_id = NULL
        WHERE id = $1`,
      [s.boardId],
    );
    expect(await requestCount(card.cardId)).toBe(0);
  });

  it('refuses a card of a workspace that is not active', async () => {
    const inactive = await deletionScene();
    const card = await preparedCard(inactive);
    await fixtureClient().query(
      `UPDATE workspaces SET status = 'PENDING_ACTIVATION', activated_at = NULL WHERE id = $1`,
      [inactive.workspaceId],
    );
    expectError(await requestDeletion(inactive, card.cardId), 'WORKSPACE_NOT_ACTIVE', 409);
    expect(await requestCount(card.cardId)).toBe(0);
  });

  it('refuses a card that already has a request, pending or authorized', async () => {
    const { cardId } = await preparedCard(s);
    expect((await requestDeletion(s, cardId)).status).toBe(200);
    expectError(await requestDeletion(s, cardId), 'DELETION_NOT_ALLOWED', 409);
    await authorizePurge(cardId);
    // Behind the purge gate every command of the card gives that one answer (System Design
    // §5.4.2 step 1), the request included.
    expectError(await requestDeletion(s, cardId), 'CARD_BEING_DELETED', 409);
    expect(await requestCount(cardId)).toBe(1);
  });

  it('lets a card whose earlier request was rejected ask again', async () => {
    const { cardId } = await preparedCard(s);
    expect((await requestDeletion(s, cardId)).status).toBe(200);
    const { decisionId } = await insertDisputeDecision(fixtureClient());
    await fixtureClient().query(
      `UPDATE card_deletion_requests SET status = 'REJECTED', rejected_by_decision_id = $2
        WHERE card_id = $1`,
      [cardId, decisionId],
    );
    expect((await requestDeletion(s, cardId)).status).toBe(200);
    expect(await requestCount(cardId)).toBe(2);
  });

  it('answers CARD_UNDER_CASE while the card has an open case', async () => {
    const { cardId } = await preparedCard(s);
    await insertDisputeCase(fixtureClient(), { cardId });
    expectError(await requestDeletion(s, cardId), 'CARD_UNDER_CASE', 409);
    expect(await requestCount(cardId)).toBe(0);
  });
});

describe('classification against a start that committed meanwhile (System Design §4.8.2)', () => {
  it('records the request as an objection against the start, with the card unchanged', async () => {
    const card = await preparedCard(s);
    const staleBody = await bodyFor(s.owner, card.cardId);
    expect((await HELD.start(s, card)).status).toBe(200);
    const before = await versionOf(card.cardId);

    const response = await as(s.owner.token)
      .post(`/cards/${card.cardId}/request-deletion`)
      .send(staleBody);

    const recorded = expectRecorded(response);
    expect(recorded.cardId).toBe(card.cardId);
    expect(await versionOf(card.cardId)).toBe(before);
    expect(await requestCount(card.cardId)).toBe(0);
    const [objection] = await testDb().prisma.$queryRaw<{ kind: string; target: string }[]>`
      SELECT o.kind::text AS kind, c.change_type::text AS target
        FROM dispute_objections o JOIN card_changes c ON c.id = o.target_change_id
       WHERE o.id = ${recorded.objectionId}::uuid`;
    expect(objection).toEqual({ kind: 'CONFLICT_PROPOSAL', target: 'STARTED' });
  });

  it('records the request as an objection against a change of the status, also when the card is back in To Do', async () => {
    // A card that went back to To Do keeps the history of its start: shown as the rows a
    // decision that undoes the start leaves, with the status and the start marker as they were.
    const card = await preparedCard(s);
    const staleBody = await bodyFor(s.owner, card.cardId);
    const base = await versionOf(card.cardId);
    const startedId = await insertCardChange(fixtureClient(), {
      cardId: card.cardId,
      changeType: 'STARTED',
      actorUserId: s.assignee.userId,
      fromStatus: 'TO_DO',
      toStatus: 'IN_PROGRESS',
      baseCardVersion: base,
      resultingCardVersion: base + 1,
    });
    await fixtureClient().query('UPDATE cards SET version = $2 WHERE id = $1', [
      card.cardId,
      base + 1,
    ]);

    const answer = await as(s.owner.token)
      .post(`/cards/${card.cardId}/request-deletion`)
      .send(staleBody);
    const recorded = expectRecorded(answer);

    expect(await requestCount(card.cardId)).toBe(0);
    const [objection] = await testDb().prisma.$queryRaw<{ target: string }[]>`
      SELECT target_change_id AS target FROM dispute_objections
       WHERE id = ${recorded.objectionId}::uuid`;
    expect(objection?.target).toBe(startedId);
  });

  it('applies a request whose context is behind only by a change it does not overlap', async () => {
    const card = await preparedCard(s);
    const staleBody = await bodyFor(s.owner, card.cardId);
    expect((await HELD['edit-metadata'](s, card)).status).toBe(200);

    const response = await as(s.owner.token)
      .post(`/cards/${card.cardId}/request-deletion`)
      .send(staleBody);

    expect(response.status).toBe(200);
    expect(codeOf(response)).toBe('OK');
    expect(await requestCount(card.cardId)).toBe(1);
  });
});

describe('what a request writes', () => {
  it('writes the change, the pending request, the version and the board revision, and answers the new version', async () => {
    const card = await preparedCard(s);
    const version = await versionOf(card.cardId);
    const revision = await boardRevisionOfCard(card.cardId);
    const operationId = uuidv7();
    const body = { ...(await bodyFor(s.owner, card.cardId)), operationId };

    const response = await as(s.owner.token)
      .post(`/cards/${card.cardId}/request-deletion`)
      .send(body);

    expect(response.status).toBe(200);
    expect(dataOf(response)).toEqual({ cardId: card.cardId, version: version + 1 });
    expect(await versionOf(card.cardId)).toBe(version + 1);
    expect(await boardRevisionOfCard(card.cardId)).toBe(revision + 1);
    const request = await requestOf(card.cardId);
    expect(request).toMatchObject({ status: 'PENDING', purgeAuthorizedAt: null });
    const [change] = await testDb().prisma.$queryRaw<
      {
        type: string;
        actor: string;
        finality: string;
        verified: boolean;
        from: string | null;
        to: string | null;
        base: number;
        resulting: number;
        window: boolean;
      }[]
    >`
      SELECT change_type::text AS type, actor_user_id AS actor, finality::text AS finality,
             anchor_verified AS verified, from_status::text AS "from", to_status::text AS "to",
             base_card_version::integer AS base, resulting_card_version::integer AS resulting,
             dispute_closes_at > persisted_at + interval '167 hours' AS window
        FROM card_changes WHERE id = ${request.changeId}::uuid`;
    expect(change).toEqual({
      type: 'DELETION_REQUESTED',
      actor: s.owner.userId,
      finality: 'OPEN',
      verified: false,
      from: null,
      to: null,
      base: version,
      resulting: version + 1,
      window: true,
    });
    const anchors = await testDb().prisma.$queryRaw<{ payload: { changeId: string } }[]>`
      SELECT payload FROM jobs
       WHERE type = 'VERIFY_CHANGE_ANCHOR'::job_type
         AND idempotency_key = ${`VERIFY_CHANGE_ANCHOR:${request.changeId}`}`;
    expect(anchors).toHaveLength(1);

    // The same operation again is the same answer and writes nothing more.
    const again = await as(s.owner.token).post(`/cards/${card.cardId}/request-deletion`).send(body);
    expect(again.status).toBe(200);
    expect(dataOf(again)).toEqual({ cardId: card.cardId, version: version + 1 });
    expect(await requestCount(card.cardId)).toBe(1);
    expect(await versionOf(card.cardId)).toBe(version + 1);
  });

  it('names no text in a job', async () => {
    const { cardId } = await preparedCard(s);
    await requestDeletion(s, cardId);
    const { changeId } = await requestOf(cardId);
    const jobs = await jobsOf('VERIFY_CHANGE_ANCHOR');
    const own = jobs.filter((job) => JSON.stringify(job.payload).includes(changeId));
    expect(own.map((job) => Object.keys(job.payload as object).sort())).toEqual([
      ['cardId', 'changeId'],
    ]);
  });
});

describe('while the request is pending (AC-39)', () => {
  it.each(Object.entries(HELD))('holds %s with CARD_DELETION_PENDING', async (_name, send) => {
    const card = await preparedCard(s);
    expect((await requestDeletion(s, card.cardId)).status).toBe(200);
    expectError(await send(s, card), 'CARD_DELETION_PENDING', 409);
  });

  it.each(Object.entries(COMMENTS))('keeps %s open', async (_name, send) => {
    const card = await preparedCard(s);
    expect((await requestDeletion(s, card.cardId)).status).toBe(200);
    const response = await send(s, card);
    expect(response.status).toBe(200);
    expect(codeOf(response)).toBe('OK');
  });

  it('keeps a manual dispute open, which freezes the card as any case does', async () => {
    const card = await preparedCard(s);
    expect((await requestDeletion(s, card.cardId)).status).toBe(200);
    const { changeId } = await requestOf(card.cardId);
    expectRecorded(await disputeTheRequest(s, card.cardId, changeId));
    // The case now holds the card first (the admission order).
    expectError(await HELD.start(s, card), 'CARD_UNDER_CASE', 409);
  });

  it('keeps a conflicting command recordable', async () => {
    const card = await preparedCard(s);
    const stale = await bodyFor(s.otherOwner, card.cardId);
    expect((await HELD['edit-metadata'](s, card)).status).toBe(200);
    expect((await requestDeletion(s, card.cardId)).status).toBe(200);
    const response = await as(s.otherOwner.token)
      .patch(`/cards/${card.cardId}`)
      .send({ ...stale, priority: 'LOW' });
    expectRecorded(response);
  });

  it('lets a case be claimed and handed over, as a card with a case is not frozen for its handlers', async () => {
    const card = await preparedCard(s);
    expect((await requestDeletion(s, card.cardId)).status).toBe(200);
    const { changeId } = await requestOf(card.cardId);
    const { caseId } = expectRecorded(await disputeTheRequest(s, card.cardId, changeId));
    const claimed = await as(s.owner.token)
      .post(`/cases/${caseId}/claim`)
      .send({ operationId: uuidv7() });
    expect(claimed.status).toBe(200);
    const transferred = await as(s.owner.token)
      .post(`/cases/${caseId}/transfer`)
      .send({ operationId: uuidv7(), toUserId: s.otherOwner.userId });
    expect(transferred.status).toBe(200);
  });

  it('holds the repair of an invalid assignment by the handler of a case, too', async () => {
    const card = await preparedCard(s);
    expect((await requestDeletion(s, card.cardId)).status).toBe(200);
    const { changeId } = await requestOf(card.cardId);
    const { caseId } = expectRecorded(await disputeTheRequest(s, card.cardId, changeId));
    expect(
      (await as(s.owner.token).post(`/cases/${caseId}/claim`).send({ operationId: uuidv7() }))
        .status,
    ).toBe(200);
    const replaced = await as(s.owner.token)
      .post(`/cards/${card.cardId}/replace-assignment`)
      .send(
        await bodyFor(s.owner, card.cardId, {
          role: 'ASSIGNEE',
          newUserId: s.otherOwner.userId,
        }),
      );
    expectError(replaced, 'CARD_DELETION_PENDING', 409);
  });
});

describe('the order of the admission check', () => {
  it('answers CARD_UNDER_CASE before CARD_DELETION_PENDING for a pending card with a case', async () => {
    const card = await preparedCard(s);
    expect((await requestDeletion(s, card.cardId)).status).toBe(200);
    await insertDisputeCase(fixtureClient(), { cardId: card.cardId });
    expectError(await HELD['edit-metadata'](s, card), 'CARD_UNDER_CASE', 409);
  });
});

describe('the reads', () => {
  const detail = async (cardId: string) => {
    const response = await as(s.owner.token).get(`/cards/${cardId}`);
    expect(response.status).toBe(200);
    return dataOf(response);
  };
  const summaryCard = async (cardId: string) => {
    const response = await as(s.owner.token).get(`/boards/${s.boardId}`);
    expect(response.status).toBe(200);
    const columns = dataOf(response).columns as { cards: { id: string; deletion: unknown }[] }[];
    return columns.flatMap((column) => column.cards).find((card) => card.id === cardId);
  };

  it('shows no deletion for a card with no request', async () => {
    const { cardId } = await preparedCard(s);
    expect((await detail(cardId)).deletion).toBeNull();
    expect((await summaryCard(cardId))?.deletion).toBeNull();
  });

  it('shows the pending request with the end of its window, in the detail and the summary', async () => {
    const { cardId } = await preparedCard(s);
    await requestDeletion(s, cardId);
    const { changeId } = await requestOf(cardId);
    const [window] = await testDb().prisma.$queryRaw<{ at: Date }[]>`
      SELECT dispute_closes_at AS at FROM card_changes WHERE id = ${changeId}::uuid`;
    const expected = { state: 'PENDING', earliestDeletionAt: window?.at.toISOString() };
    expect((await detail(cardId)).deletion).toEqual(expected);
    expect((await summaryCard(cardId))?.deletion).toEqual(expected);
  });

  it('shows the authorized purge, and stops showing a request that was rejected', async () => {
    const { cardId } = await preparedCard(s);
    await requestDeletion(s, cardId);
    await authorizePurge(cardId);
    expect(((await detail(cardId)).deletion as { state: string }).state).toBe('PURGE_AUTHORIZED');
    expect(((await summaryCard(cardId))?.deletion as { state: string }).state).toBe(
      'PURGE_AUTHORIZED',
    );

    const other = await preparedCard(s);
    await requestDeletion(s, other.cardId);
    const { decisionId } = await insertDisputeDecision(fixtureClient());
    await fixtureClient().query(
      `UPDATE card_deletion_requests SET status = 'REJECTED', rejected_by_decision_id = $2
        WHERE card_id = $1`,
      [other.cardId, decisionId],
    );
    expect((await detail(other.cardId)).deletion).toBeNull();
    expect((await summaryCard(other.cardId))?.deletion).toBeNull();
  });
});
