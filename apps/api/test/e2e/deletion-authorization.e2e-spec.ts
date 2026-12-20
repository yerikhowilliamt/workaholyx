// The purge authorization of a deletion request (System Design §5.4.2 step 1, FR-33, AC-46, V-05,
// V-16) on real PostgreSQL: when the finalizer authorizes, that it takes the card's gate and
// waits for a registration in flight, and that from the authorization on every admitting command
// of the card is refused. The request and its hold are in card-deletion.e2e-spec.ts. A window is
// moved by writing the change row, never by a faked clock.
import type { Response } from 'supertest';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { waitUntilBlocked } from '../support/barrier';
import {
  as,
  expectError,
  expectRecorded,
  fixtureClient,
  lockWaiterPid,
  recordSecret,
  setupGovernanceApp,
  testDb,
  useBarrier,
  workspaceActorIn,
} from '../support/governance-app';
import {
  authorizePurge,
  bodyFor,
  boardRevisionOfCard,
  COMMENTS,
  disputeTheRequest,
  HELD,
  type PreparedCard,
  preparedCard,
  requestDeletion,
  requestOf,
  runFinalizer,
  type DeletionScene,
  deletionScene,
  versionOf,
} from '../support/deletion-scene';
import {
  cardContextRef,
  commentContextRef,
  insertDisputeCase,
  insertDisputeDecision,
  setChangeWindow,
} from '../support/fixtures';

jest.setTimeout(60_000);

setupGovernanceApp();

let s: DeletionScene;
beforeAll(async () => {
  s = await deletionScene();
});

const purgeJobs = (cardId: string) =>
  testDb().prisma.$queryRaw<{ status: string; key: string; payload: unknown }[]>`
    SELECT status::text AS status, idempotency_key AS key, payload
      FROM jobs WHERE type = 'PURGE_CARD'::job_type AND payload ->> 'cardId' = ${cardId}`;

const changeOf = async (changeId: string) => {
  const [row] = await testDb().prisma.$queryRaw<{ finality: string; verified: boolean }[]>`
    SELECT finality::text AS finality, anchor_verified AS verified
      FROM card_changes WHERE id = ${changeId}::uuid`;
  if (row === undefined) throw new Error('No such change.');
  return row;
};

const closed = (changeId: string, verified = true) =>
  setChangeWindow(fixtureClient(), changeId, {
    disputeClosesAt: new Date(Date.now() - 60_000),
    anchorVerified: verified,
  });

/** A card with a pending deletion request. */
async function requested() {
  const card = await preparedCard(s);
  expect((await requestDeletion(s, card.cardId)).status).toBe(200);
  return { card, ...(await requestOf(card.cardId)) };
}

describe('the authorization (System Design §5.4.2 step 1)', () => {
  it('authorizes a request whose window closed with a verified anchor, once', async () => {
    const { card, changeId } = await requested();
    const revision = await boardRevisionOfCard(card.cardId);

    await authorizePurge(card.cardId);

    const request = await requestOf(card.cardId);
    expect(request.status).toBe('PURGE_AUTHORIZED');
    expect(request.purgeAuthorizedAt).not.toBeNull();
    expect(await changeOf(changeId)).toEqual({ finality: 'FINAL', verified: true });
    expect(await purgeJobs(card.cardId)).toEqual([
      { status: 'PENDING', key: `PURGE_CARD:${card.cardId}`, payload: { cardId: card.cardId } },
    ]);
    expect(await boardRevisionOfCard(card.cardId)).toBe(revision + 1);

    // Run again: nothing is written twice.
    const first = (await requestOf(card.cardId)).purgeAuthorizedAt;
    expect(await runFinalizer(changeId, card.cardId)).toEqual({ outcome: 'succeeded' });
    expect((await requestOf(card.cardId)).purgeAuthorizedAt).toEqual(first);
    expect(await purgeJobs(card.cardId)).toHaveLength(1);
    expect(await boardRevisionOfCard(card.cardId)).toBe(revision + 1);
  });

  it('does not authorize while the anchor is unverified, however late', async () => {
    const { card, changeId } = await requested();
    await closed(changeId, false);

    expect(await runFinalizer(changeId, card.cardId)).toEqual({ outcome: 'succeeded' });

    expect((await requestOf(card.cardId)).status).toBe('PENDING');
    expect(await changeOf(changeId)).toEqual({ finality: 'OPEN', verified: false });
    expect(await purgeJobs(card.cardId)).toEqual([]);
  });

  it('does not authorize before the window closes, and schedules itself for the close', async () => {
    const { card, changeId } = await requested();
    await setChangeWindow(fixtureClient(), changeId, {
      disputeClosesAt: new Date(Date.now() + 3_600_000),
      anchorVerified: true,
    });

    expect(await runFinalizer(changeId, card.cardId)).toEqual({ outcome: 'succeeded' });

    expect((await requestOf(card.cardId)).status).toBe('PENDING');
    expect(await changeOf(changeId)).toMatchObject({ finality: 'OPEN' });
    expect(await purgeJobs(card.cardId)).toEqual([]);
  });

  it('waits for an open case on the card, and authorizes when the finalizer runs after it closed', async () => {
    const { card, changeId } = await requested();
    const { caseId } = await insertDisputeCase(fixtureClient(), { cardId: card.cardId });
    await closed(changeId);
    const revision = await boardRevisionOfCard(card.cardId);

    expect(await runFinalizer(changeId, card.cardId)).toEqual({ outcome: 'succeeded' });

    // The change is final, the request still waits, and nothing the summary shows has changed.
    expect(await changeOf(changeId)).toMatchObject({ finality: 'FINAL' });
    expect((await requestOf(card.cardId)).status).toBe('PENDING');
    expect(await purgeJobs(card.cardId)).toEqual([]);
    expect(await boardRevisionOfCard(card.cardId)).toBe(revision);

    await fixtureClient().query(
      `UPDATE dispute_cases SET status = 'CLOSED', closed_at = now() WHERE id = $1`,
      [caseId],
    );
    expect(await runFinalizer(changeId, card.cardId)).toEqual({ outcome: 'succeeded' });

    expect((await requestOf(card.cardId)).status).toBe('PURGE_AUTHORIZED');
    expect(await purgeJobs(card.cardId)).toHaveLength(1);
    expect(await boardRevisionOfCard(card.cardId)).toBe(revision + 1);
  });

  it('leaves a request that was rejected as it is', async () => {
    const { card, changeId } = await requested();
    const { decisionId } = await insertDisputeDecision(fixtureClient());
    await fixtureClient().query(
      `UPDATE card_deletion_requests SET status = 'REJECTED', rejected_by_decision_id = $2
        WHERE card_id = $1`,
      [card.cardId, decisionId],
    );
    await closed(changeId);

    expect(await runFinalizer(changeId, card.cardId)).toEqual({ outcome: 'succeeded' });

    expect((await requestOf(card.cardId)).status).toBe('REJECTED');
    expect(await purgeJobs(card.cardId)).toEqual([]);
  });

  it('puts nothing but the card ID in the purge job', async () => {
    const { card } = await requested();
    await authorizePurge(card.cardId);
    const [job] = await purgeJobs(card.cardId);
    expect(Object.keys(job?.payload as object)).toEqual(['cardId']);
  });
});

describe('the gate (V-05)', () => {
  it('waits for a registration in flight against the request and then leaves the change it disputed', async () => {
    const { card, changeId } = await requested();
    // Long enough for the registration to sample its time inside the window, short enough that
    // the held transactions stay under Prisma's 5 s limit for an interactive transaction.
    await fixtureClient().query(
      `UPDATE card_changes SET anchor_verified = true,
              dispute_closes_at = clock_timestamp() + interval '2 seconds' WHERE id = $1`,
      [changeId],
    );
    const [window] = await testDb().prisma.$queryRaw<{ text: string }[]>`
      SELECT dispute_closes_at::text AS text FROM card_changes WHERE id = ${changeId}::uuid`;

    const barrier = useBarrier();
    const held = barrier.checkpoint('dispute before COMMIT', 'beforeCommit', {
      label: 'card.dispute',
    });
    const registration: Promise<Response> = disputeTheRequest(s, card.cardId, changeId).then(
      (response) => response,
    );
    await held.reached;

    const finalizing = runFinalizer(changeId, card.cardId);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.waitEventType).toBe('Lock');

    for (;;) {
      const [now] = await testDb().prisma.$queryRaw<{ passed: boolean }[]>`
        SELECT clock_timestamp() > ${window?.text}::timestamptz AS passed`;
      if (now?.passed === true) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    held.release();

    expectRecorded(await registration);
    expect(await finalizing).toEqual({ outcome: 'succeeded' });
    expect(await changeOf(changeId)).toMatchObject({ finality: 'UNDER_CASE' });
    expect((await requestOf(card.cardId)).status).toBe('PENDING');
    expect(await purgeJobs(card.cardId)).toEqual([]);
  });

  it('waits for a registration in flight against another change and does not authorize behind its case', async () => {
    const { card, changeId } = await requested();
    await closed(changeId);
    const [created] = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM card_changes
       WHERE card_id = ${card.cardId}::uuid AND change_type = 'CREATED'`;

    const barrier = useBarrier();
    const held = barrier.checkpoint('dispute before COMMIT', 'beforeCommit', {
      label: 'card.dispute',
    });
    const registration: Promise<Response> = disputeTheRequest(
      s,
      card.cardId,
      created?.id ?? '',
    ).then((response) => response);
    await held.reached;

    const finalizing = runFinalizer(changeId, card.cardId);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.waitEventType).toBe('Lock');
    held.release();

    expectRecorded(await registration);
    expect(await finalizing).toEqual({ outcome: 'succeeded' });
    expect(await changeOf(changeId)).toMatchObject({ finality: 'FINAL' });
    expect((await requestOf(card.cardId)).status).toBe('PENDING');
    expect(await purgeJobs(card.cardId)).toEqual([]);
  });
});

describe('after the authorization every admitting command is refused (System Design §5.4.2 step 1)', () => {
  it.each(Object.entries({ ...HELD, ...COMMENTS }))(
    'refuses %s with CARD_BEING_DELETED',
    async (_name, send) => {
      const { card } = await requested();
      await authorizePurge(card.cardId);
      expectError(await send(s, card), 'CARD_BEING_DELETED', 409);
    },
  );

  it('refuses a manual dispute, even against the request itself', async () => {
    const { card, changeId } = await requested();
    await authorizePurge(card.cardId);
    expectError(await disputeTheRequest(s, card.cardId, changeId), 'CARD_BEING_DELETED', 409);
  });

  it('refuses a command that conflicts with a change that can still be disputed, and records nothing', async () => {
    const card = await preparedCard(s);
    const stale = await bodyFor(s.otherOwner, card.cardId);
    // A change made before the request whose anchor was never verified is still open.
    expect((await HELD['edit-metadata'](s, card)).status).toBe(200);
    expect((await requestDeletion(s, card.cardId)).status).toBe(200);
    await authorizePurge(card.cardId);

    const response = await as(s.otherOwner.token)
      .patch(`/cards/${card.cardId}`)
      .send({ ...stale, priority: 'LOW' });

    expectError(response, 'CARD_BEING_DELETED', 409);
    const [objections] = await testDb().prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::integer AS n FROM dispute_cases WHERE card_id = ${card.cardId}::uuid`;
    expect(objections?.n).toBe(0);
  });

  it('answers CARD_BEING_DELETED before CARD_UNDER_CASE for an authorized card that has an open case', async () => {
    const { card } = await requested();
    await authorizePurge(card.cardId);
    const { caseId } = await insertDisputeCase(fixtureClient(), {
      cardId: card.cardId,
      handlerUserId: s.owner.userId,
    });

    expectError(await HELD['edit-metadata'](s, card), 'CARD_BEING_DELETED', 409);
    expectError(
      await as(s.otherOwner.token).post(`/cases/${caseId}/claim`).send({ operationId: uuidv7() }),
      'CARD_BEING_DELETED',
      409,
    );
    expectError(
      await as(s.owner.token)
        .post(`/cases/${caseId}/transfer`)
        .send({ operationId: uuidv7(), toUserId: s.otherOwner.userId }),
      'CARD_BEING_DELETED',
      409,
    );
  });

  // The gate comes before the observed context and the classification, so a card behind it gives
  // one answer to every command whatever view the caller holds: an expired token would otherwise
  // be CONTEXT_EXPIRED, and a view from before the request STALE_FINAL (the request's change is
  // final and overlaps the status).
  const VIEWED = {
    start: { by: 'assignee', path: (c) => `/cards/${c.cardId}/start`, fields: () => ({}) },
    cancel: {
      by: 'owner',
      path: (c) => `/cards/${c.cardId}/cancel`,
      fields: () => ({ reason: recordSecret(`Reason ${uuidv7()}`) }),
    },
    'edit-metadata': {
      by: 'owner',
      method: 'patch',
      path: (c) => `/cards/${c.cardId}`,
      fields: () => ({ priority: 'HIGH' }),
    },
    'replace-assignment': {
      by: 'owner',
      path: (c) => `/cards/${c.cardId}/replace-assignment`,
      fields: () => ({ role: 'ASSIGNEE', newUserId: s.otherOwner.userId }),
    },
    'request-deletion': {
      by: 'owner',
      path: (c) => `/cards/${c.cardId}/request-deletion`,
      fields: () => ({}),
    },
    'attachment-finalize': {
      by: 'assignee',
      path: (c) => `/cards/${c.cardId}/attachments`,
      fields: (c) => ({ uploadAttemptId: c.uploadAttemptId }),
    },
    'attachment-remove': {
      by: 'assignee',
      path: (c) => `/attachments/${c.attachmentId}/remove`,
      fields: () => ({}),
    },
  } satisfies Record<
    string,
    {
      readonly by: 'assignee' | 'owner';
      readonly method?: 'patch';
      readonly path: (card: PreparedCard) => string;
      readonly fields: (card: PreparedCard) => Record<string, unknown>;
    }
  >;
  type Viewed = (typeof VIEWED)[keyof typeof VIEWED];

  const sendViewed = (command: Viewed, card: PreparedCard, body: Record<string, unknown>) => {
    const client = as(s[command.by].token);
    const path = command.path(card);
    return ('method' in command ? client.patch(path) : client.post(path)).send(body);
  };

  const twentyMinutesAgo = () => new Date(Date.now() - 20 * 60_000);

  it.each(Object.keys(VIEWED) as (keyof typeof VIEWED)[])(
    'refuses %s with CARD_BEING_DELETED from an expired view',
    async (name) => {
      const command = VIEWED[name];
      const { card } = await requested();
      await authorizePurge(card.cardId);
      const expectedVersion = await versionOf(card.cardId);
      const body = {
        operationId: uuidv7(),
        expectedVersion,
        contextRef: await cardContextRef(fixtureClient(), s[command.by].userId, card.cardId, {
          version: expectedVersion,
          issuedAt: twentyMinutesAgo(),
        }),
        ...command.fields(card),
      };
      expectError(await sendViewed(command, card, body), 'CARD_BEING_DELETED', 409);
    },
  );

  it.each(['edit', 'delete'] as const)(
    'refuses a comment %s with CARD_BEING_DELETED from an expired view',
    async (kind) => {
      const { card } = await requested();
      await authorizePurge(card.cardId);
      const body = {
        operationId: uuidv7(),
        expectedVersionNo: 1,
        contextRef: await commentContextRef(fixtureClient(), s.assignee.userId, card.commentId, {
          version: 1,
          issuedAt: twentyMinutesAgo(),
        }),
        ...(kind === 'edit' ? { body: recordSecret(`Comment ${uuidv7()}`) } : {}),
      };
      const client = as(s.assignee.token);
      const sent =
        kind === 'edit'
          ? client.patch(`/comments/${card.commentId}`)
          : client.post(`/comments/${card.commentId}/delete`);
      expectError(await sent.send(body), 'CARD_BEING_DELETED', 409);
    },
  );

  it.each(Object.keys(VIEWED) as (keyof typeof VIEWED)[])(
    'refuses %s with CARD_BEING_DELETED from a view read before the request',
    async (name) => {
      const command = VIEWED[name];
      const card = await preparedCard(s);
      const body = await bodyFor(s[command.by], card.cardId, command.fields(card));
      expect((await requestDeletion(s, card.cardId)).status).toBe(200);
      await authorizePurge(card.cardId);
      expectError(await sendViewed(command, card, body), 'CARD_BEING_DELETED', 409);
    },
  );

  // The gate comes before the hold too: the reviewer's membership ended, so every assignment of the
  // card is on hold (FR-20), and the card still answers CARD_BEING_DELETED. Its own scene, because
  // the ended membership would hold the shared scene's cards.
  it.each(['start', 'edit-metadata', 'attachment-finalize', 'attachment-remove'] as const)(
    'refuses %s with CARD_BEING_DELETED, not ASSIGNMENT_ON_HOLD, on a held card',
    async (name) => {
      const held = await deletionScene();
      const card = await preparedCard(held);
      expect((await requestDeletion(held, card.cardId)).status).toBe(200);
      await authorizePurge(card.cardId);
      await fixtureClient().query(
        `UPDATE workspace_memberships SET status = 'ENDED', end_reason = 'LEFT', ended_at = now()
          WHERE id = $1`,
        [held.reviewer.workspaceEpisodeId],
      );
      expectError(await HELD[name](held, card), 'CARD_BEING_DELETED', 409);
    },
  );

  // The gate comes after the caller's authority: a person who may not send the command is told so,
  // and learns nothing about the card's deletion. One row per code path, each sent by someone the
  // path's own rule refuses.
  interface Caller {
    readonly token: string;
    readonly userId: string;
  }
  const cardCommandBy =
    (name: keyof typeof VIEWED, caller: () => Caller) => async (card: PreparedCard) => {
      const command = VIEWED[name];
      const client = as(caller().token);
      const path = command.path(card);
      const body = await bodyFor(caller(), card.cardId, command.fields(card));
      return ('method' in command ? client.patch(path) : client.post(path)).send(body);
    };
  const commentBy = (kind: 'edit' | 'delete') => async (card: PreparedCard) => {
    const client = as(s.reviewer.token);
    const body = {
      operationId: uuidv7(),
      expectedVersionNo: 1,
      contextRef: await commentContextRef(fixtureClient(), s.reviewer.userId, card.commentId, {
        version: 1,
      }),
      ...(kind === 'edit' ? { body: recordSecret(`Comment ${uuidv7()}`) } : {}),
    };
    return (
      kind === 'edit'
        ? client.patch(`/comments/${card.commentId}`)
        : client.post(`/comments/${card.commentId}/delete`)
    ).send(body);
  };
  const NOT_THEIRS = {
    'start by the reviewer': cardCommandBy('start', () => s.reviewer),
    'cancel by the assignee': cardCommandBy('cancel', () => s.assignee),
    'edit-metadata by the assignee': cardCommandBy('edit-metadata', () => s.assignee),
    'replace-assignment by the assignee': cardCommandBy('replace-assignment', () => s.assignee),
    'request-deletion by the assignee': cardCommandBy('request-deletion', () => s.assignee),
    'attachment-remove by the reviewer': cardCommandBy('attachment-remove', () => s.reviewer),
    'comment-edit by the reviewer': commentBy('edit'),
    'comment-delete by the reviewer': commentBy('delete'),
    'comment-create by a member who holds no assignment': async (card: PreparedCard) => {
      const member = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
      return as(member.token)
        .post(`/cards/${card.cardId}/comments`)
        .send({ operationId: uuidv7(), body: recordSecret(`Comment ${uuidv7()}`) });
    },
  } satisfies Record<string, (card: PreparedCard) => Promise<Response>>;

  it.each(Object.keys(NOT_THEIRS) as (keyof typeof NOT_THEIRS)[])(
    'keeps FORBIDDEN before the gate for %s',
    async (name) => {
      const { card } = await requested();
      await authorizePurge(card.cardId);
      expectError(await NOT_THEIRS[name](card), 'FORBIDDEN', 403);
    },
  );

  it('refuses a claim and a transfer of a case that closed earlier', async () => {
    const card = await preparedCard(s);
    const { caseId } = await insertDisputeCase(fixtureClient(), {
      cardId: card.cardId,
      status: 'CLOSED',
      closedAt: new Date(),
      handlerUserId: s.owner.userId,
    });
    expect((await requestDeletion(s, card.cardId)).status).toBe(200);
    await authorizePurge(card.cardId);

    expectError(
      await as(s.otherOwner.token).post(`/cases/${caseId}/claim`).send({ operationId: uuidv7() }),
      'CARD_BEING_DELETED',
      409,
    );
    expectError(
      await as(s.owner.token)
        .post(`/cases/${caseId}/transfer`)
        .send({ operationId: uuidv7(), toUserId: s.otherOwner.userId }),
      'CARD_BEING_DELETED',
      409,
    );
  });

  it('still lets the card be read, with its contents, until the purge job runs (design.md §5.1)', async () => {
    const { card } = await requested();
    await authorizePurge(card.cardId);
    const response = await as(s.owner.token).get(`/cards/${card.cardId}`);
    expect(response.status).toBe(200);
    expect((response.body as { data: { deletion: { state: string } } }).data.deletion.state).toBe(
      'PURGE_AUTHORIZED',
    );
    expect((await as(s.assignee.token).get(`/cards/${card.cardId}/changes`)).status).toBe(200);
  });
});
