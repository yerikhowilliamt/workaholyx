// The case and its handler (FR-37, System Design §4.5, §4.8.3), on real PostgreSQL: who may read a
// case, who may claim it and hand it over, the race of two claims (V-06, AC-24), and the handler's
// repair of an invalid assignment while the card is frozen (AC-38). The release of a handler who
// leaves is in handler-release.e2e-spec.ts.
import { disputeCaseSchema } from '@workaholyx/contracts';
import type { Response } from 'supertest';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { RealtimePublisher } from '../../src/modules/realtime/realtime-publisher';
import { waitUntilBlocked } from '../support/barrier';
import {
  account,
  api,
  appGet,
  as,
  cookie,
  expectError,
  expectFields,
  expectLimited,
  expectNoSecretLogged,
  fixtureClient,
  lockWaiterPid,
  logged,
  logMark,
  ownedWorkspace,
  rateLimiter,
  recordSecret,
  setupGovernanceApp,
  testDb,
  uniqueBoardName,
  useBarrier,
  type WorkspaceActor,
  workspaceActorIn,
} from '../support/governance-app';
import {
  cardContextRef,
  insertBoard,
  insertCard,
  insertDisputeCase,
  insertDisputeEvidence,
  insertDisputeObjection,
  setChangeWindow,
} from '../support/fixtures';

jest.setTimeout(30_000);

setupGovernanceApp();

interface Actor {
  readonly token: string;
  readonly userId: string;
}

interface Setup {
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly boardId: string;
  /** Workspace Owners: the first and a second one. */
  readonly owner: WorkspaceActor;
  readonly otherOwner: WorkspaceActor;
  readonly assignee: WorkspaceActor;
  readonly reviewer: WorkspaceActor;
  /** An effective member with no assignment. */
  readonly member: WorkspaceActor;
  /** The Organization Owner, who has no workspace episode. */
  readonly organizationOwner: Actor;
}

const makeEligible = (actor: WorkspaceActor) =>
  fixtureClient().query('UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1', [
    actor.workspaceEpisodeId,
  ]);

/** An active workspace with review required, two owners, an assignee, a reviewer, a member and a board. */
async function setup(): Promise<Setup> {
  const { organizationId, workspaceId, owner, organizationOwner } = await ownedWorkspace();
  await makeEligible(owner);
  const otherOwner = await workspaceActorIn(workspaceId, organizationId, 'workspace owner');
  const assignee = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  const reviewer = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  await makeEligible(reviewer);
  const member = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  const boardId = await insertBoard(fixtureClient(), {
    workspaceId,
    createdByUserId: owner.userId,
    name: uniqueBoardName(),
  });
  return {
    organizationId,
    workspaceId,
    boardId,
    owner,
    otherOwner,
    assignee,
    reviewer,
    member,
    organizationOwner,
  };
}

/** A card of the setup (inserted, at version 0) with an open case, unclaimed by default. */
async function caseOf(
  s: Setup,
  overrides: { handler?: Actor; status?: 'OPEN' | 'CLOSED'; origin?: 'MANUAL' } = {},
): Promise<{ caseId: string; cardId: string }> {
  const { cardId } = await insertCard(fixtureClient(), {
    boardId: s.boardId,
    workspaceId: s.workspaceId,
    assigneeUserId: s.assignee.userId,
    reviewerUserId: s.reviewer.userId,
    createdByUserId: s.owner.userId,
    title: recordSecret(`Card ${uuidv7()}`),
  });
  return insertDisputeCase(fixtureClient(), {
    cardId,
    origin: overrides.origin ?? 'MANUAL',
    status: overrides.status ?? 'OPEN',
    closedAt: overrides.status === 'CLOSED' ? new Date() : null,
    handlerUserId: overrides.handler?.userId ?? null,
  });
}

const get = (actor: Actor, caseId: string): Promise<Response> =>
  as(actor.token).get(`/cases/${caseId}`);

const claimBody = (operationId = uuidv7()) => ({ operationId });
const transferBody = (toUserId: string, operationId = uuidv7()) => ({ operationId, toUserId });

// `.then` sends the request now: a supertest request is lazy, and a test that holds one
// transaction at a barrier while it starts another needs both on the wire.
const claim = (actor: Actor, caseId: string, body: object = claimBody()): Promise<Response> =>
  as(actor.token)
    .post(`/cases/${caseId}/claim`)
    .send(body)
    .then((response) => response);

const transfer = (actor: Actor, caseId: string, body: object): Promise<Response> =>
  as(actor.token)
    .post(`/cases/${caseId}/transfer`)
    .send(body)
    .then((response) => response);

interface Handled {
  readonly caseId: string;
  readonly cardId: string;
  readonly handlerUserId: string;
  readonly caseRevision: number;
}

function expectHandled(response: Response): Handled {
  expect(response.status).toBe(200);
  const body = response.body as { data: Handled; errors: null; code: string; status: number };
  expect(body).toMatchObject({ errors: null, code: 'OK', status: 200 });
  return body.data;
}

interface CaseRow {
  readonly handler: string | null;
  readonly revision: number;
  readonly status: string;
}

async function caseRow(caseId: string): Promise<CaseRow> {
  const [row] = await testDb().prisma.$queryRaw<CaseRow[]>`
    SELECT handler_user_id AS handler, case_revision::integer AS revision, status::text AS status
      FROM dispute_cases WHERE id = ${caseId}::uuid`;
  if (row === undefined) throw new Error('No such case.');
  return row;
}

interface EventRow {
  readonly type: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly actor: string | null;
  readonly reason: string | null;
}

async function eventsOf(caseId: string): Promise<EventRow[]> {
  return testDb().prisma.$queryRaw<EventRow[]>`
    SELECT event_type::text AS type, from_user_id AS "from", to_user_id AS "to",
           actor_user_id AS actor, release_reason::text AS reason
      FROM dispute_handler_events WHERE case_id = ${caseId}::uuid ORDER BY occurred_at, id`;
}

async function receiptOf(operationId: string): Promise<Record<string, unknown> | undefined> {
  const [row] = await testDb().prisma.$queryRaw<Record<string, unknown>[]>`
    SELECT status::text AS status, outcome_code AS "outcomeCode", result_ref AS "resultRef",
           command_type AS "commandType"
      FROM operation_receipts WHERE id = ${operationId}::uuid`;
  return row;
}

async function boardRevision(boardId: string): Promise<number> {
  const [row] = await testDb().prisma.$queryRaw<{ revision: number }[]>`
    SELECT board_revision::integer AS revision FROM boards WHERE id = ${boardId}::uuid`;
  return row?.revision ?? -1;
}

// The caller states that cannot read the card: the case answers each as `GET /cards/:id` does.
const UNREADABLE = [
  'none',
  'organization member',
  'deactivated organization member',
  'ended in workspace',
  'deactivated in workspace',
  'deactivated in organization',
  'other workspace owner',
] as const;

// ---------------------------------------------------------------------------------------------

describe('who may read a case (FR-10, FR-37: other owners may inspect)', () => {
  it.each([
    ['a Workspace Owner who is not the handler', (s: Setup) => s.otherOwner],
    ['the handler', (s: Setup) => s.owner],
    ['the assignee', (s: Setup) => s.assignee],
    ['the reviewer', (s: Setup) => s.reviewer],
    ['a member with no assignment', (s: Setup) => s.member],
    ['an Organization Owner without a workspace episode', (s: Setup) => s.organizationOwner],
  ] as const)('answers %s', async (_, who) => {
    const s = await setup();
    const { caseId, cardId } = await caseOf(s, { handler: s.owner });
    const response = await get(who(s), caseId);
    expect(response.status).toBe(200);
    expect(disputeCaseSchema.parse((response.body as { data: unknown }).data)).toMatchObject({
      id: caseId,
      cardId,
      handler: { id: s.owner.userId },
    });
  });

  it.each(UNREADABLE)('answers a caller who is %s as the card read does', async (state) => {
    const s = await setup();
    const { caseId, cardId } = await caseOf(s);
    const actor = await workspaceActorIn(s.workspaceId, s.organizationId, state);
    const read = await as(actor.token).get(`/cards/${cardId}`);
    expect([403, 404]).toContain(read.status);
    const response = await get(actor, caseId);
    expect(response.status).toBe(read.status);
    expect((response.body as { code: string }).code).toBe((read.body as { code: string }).code);
  });

  it('answers 401 without a session and 403 EMAIL_NOT_VERIFIED to an unverified one', async () => {
    const s = await setup();
    const { caseId } = await caseOf(s);
    expectError(await api().get(`/cases/${caseId}`), 'UNAUTHENTICATED', 401);
    const unverified = await account();
    expectError(
      await api().get(`/cases/${caseId}`).set('Cookie', cookie(unverified.token)),
      'EMAIL_NOT_VERIFIED',
      403,
    );
  });

  it('answers NOT_FOUND for an unknown case and 400 for a malformed ID', async () => {
    const s = await setup();
    expectError(await get(s.owner, uuidv7()), 'NOT_FOUND', 404);
    expectFields(await get(s.owner, 'not-an-id'), ['params.caseId']);
  });
});

describe('what a case shows (FR-37)', () => {
  it('lists the case, its objections with the challenged change and the evidence, and its events', async () => {
    const s = await setup();
    const { caseId, cardId } = await caseOf(s, { handler: s.owner, origin: 'MANUAL' });
    const client = fixtureClient();
    const reason = recordSecret(`Reason ${uuidv7()}`);
    const manual = await insertDisputeObjection(client, {
      caseId,
      submittedByUserId: s.assignee.userId,
      reason,
      expectedOutcome: recordSecret(`Outcome ${uuidv7()}`),
      registeredAt: new Date(Date.now() - 2_000),
    });
    await insertDisputeEvidence(client, { objectionId: manual.objectionId });
    const contextRef = recordSecret(`v1.signed-${uuidv7()}`);
    const proposal = await insertDisputeObjection(client, {
      caseId,
      kind: 'CONFLICT_PROPOSAL',
      submittedByUserId: s.reviewer.userId,
      proposedCommand: JSON.stringify({ command: 'card.approve', expectedVersion: 3 }),
      observedContextRef: contextRef,
      registeredAt: new Date(Date.now() - 1_000),
    });
    await client.query(
      `INSERT INTO dispute_handler_events (id, case_id, event_type, to_user_id, actor_user_id, occurred_at)
       VALUES ($1, $2, 'CLAIMED', $3, $3, now())`,
      [uuidv7(), caseId, s.owner.userId],
    );

    const response = await get(s.otherOwner, caseId);
    expect(response.status).toBe(200);
    const shown = disputeCaseSchema.parse((response.body as { data: unknown }).data);
    expect(shown).toMatchObject({ id: caseId, cardId, origin: 'MANUAL', status: 'OPEN' });
    expect(shown.objections.map((one) => one.id)).toEqual([
      manual.objectionId,
      proposal.objectionId,
    ]);
    expect(shown.objections[0]).toMatchObject({
      kind: 'MANUAL_OBJECTION',
      reason,
      submittedBy: { id: s.assignee.userId },
      targetChange: { id: manual.targetChangeId, changeType: 'CREATED' },
      evidence: [{ cardChangeId: manual.targetChangeId }],
    });
    expect(shown.objections[1]).toMatchObject({
      kind: 'CONFLICT_PROPOSAL',
      proposedCommand: { command: 'card.approve', expectedVersion: 3 },
      evidence: [],
    });
    expect(shown.handlerEvents).toEqual([
      expect.objectContaining({
        eventType: 'CLAIMED',
        to: { id: s.owner.userId, name: expect.any(String) as string },
        releaseReason: null,
      }),
    ]);
    // The signed context of a proposal belongs to its author and is not shown.
    expect(JSON.stringify(response.body)).not.toContain(contextRef);
  });

  it('reads a case that the manual dispute intake wrote: strict contract, the evidence, no signed context', async () => {
    const s = await setup();
    const { cardId } = await insertCard(fixtureClient(), {
      boardId: s.boardId,
      workspaceId: s.workspaceId,
      assigneeUserId: s.assignee.userId,
      reviewerUserId: s.reviewer.userId,
      createdByUserId: s.owner.userId,
    });
    expect(
      (
        await as(s.assignee.token)
          .post(`/cards/${cardId}/start`)
          .send({
            operationId: uuidv7(),
            expectedVersion: 0,
            contextRef: await cardContextRef(fixtureClient(), s.assignee.userId, cardId, {
              version: 0,
            }),
          })
      ).status,
    ).toBe(200);
    const [started] = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM card_changes WHERE card_id = ${cardId}::uuid AND change_type = 'STARTED'`;
    if (started === undefined) throw new Error('The card has no start change.');
    await setChangeWindow(fixtureClient(), started.id, {
      disputeClosesAt: new Date(Date.now() + 3_600_000),
      anchorVerified: true,
    });
    const reason = recordSecret(`Reason ${uuidv7()}`);
    const disputed = await as(s.assignee.token)
      .post(`/cards/${cardId}/disputes`)
      .send({
        operationId: uuidv7(),
        targetChangeId: started.id,
        reason,
        expectedOutcome: recordSecret(`Outcome ${uuidv7()}`),
        evidence: [{ cardChangeId: started.id }],
      });
    expect(disputed.status).toBe(200);
    const [row] = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM dispute_cases WHERE card_id = ${cardId}::uuid`;
    if (row === undefined) throw new Error('The intake wrote no case.');

    const response = await get(s.otherOwner, row.id);
    expect(response.status).toBe(200);
    const shown = disputeCaseSchema.parse((response.body as { data: unknown }).data);
    expect(shown).toMatchObject({
      id: row.id,
      cardId,
      origin: 'MANUAL',
      status: 'OPEN',
      handler: null,
    });
    expect(shown.objections).toHaveLength(1);
    expect(shown.objections[0]).toMatchObject({
      kind: 'MANUAL_OBJECTION',
      reason,
      submittedBy: { id: s.assignee.userId },
      targetChange: { id: started.id, changeType: 'STARTED' },
      evidence: [{ cardChangeId: started.id }],
    });
    // A signed context belongs to its author and is not part of the answer.
    expect(JSON.stringify(response.body).toLowerCase()).not.toContain('contextref');
  });

  it('reads a closed case', async () => {
    const s = await setup();
    const { caseId } = await caseOf(s, { status: 'CLOSED', handler: s.owner });
    const response = await get(s.member, caseId);
    expect(response.status).toBe(200);
    expect((response.body as { data: { status: string } }).data.status).toBe('CLOSED');
  });
});

describe('claim (FR-37, AC-24)', () => {
  it('makes the owner the handler: one CLAIMED event, the case revision advanced, the board unchanged', async () => {
    const s = await setup();
    const { caseId, cardId } = await caseOf(s);
    const revision = await boardRevision(s.boardId);
    const answer = expectHandled(await claim(s.owner, caseId));
    expect(answer).toEqual({
      caseId,
      cardId,
      handlerUserId: s.owner.userId,
      caseRevision: 1,
    });
    expect(await caseRow(caseId)).toEqual({ handler: s.owner.userId, revision: 1, status: 'OPEN' });
    expect(await eventsOf(caseId)).toEqual([
      { type: 'CLAIMED', from: null, to: s.owner.userId, actor: s.owner.userId, reason: null },
    ]);
    expect(await boardRevision(s.boardId)).toBe(revision);
  });

  it.each([
    ['a workspace member who is not assigned', (s: Setup) => s.member],
    ['the assignee, who is not an owner', (s: Setup) => s.assignee],
    ['the reviewer, who is not an owner', (s: Setup) => s.reviewer],
    ['an Organization Owner without a workspace episode', (s: Setup) => s.organizationOwner],
  ] as const)('refuses %s with FORBIDDEN and stores the refusal', async (_, who) => {
    const s = await setup();
    const { caseId } = await caseOf(s);
    const body = claimBody();
    expectError(await claim(who(s), caseId, body), 'FORBIDDEN', 403);
    expect(await receiptOf(body.operationId)).toMatchObject({
      status: 'REJECTED',
      outcomeCode: 'FORBIDDEN',
    });
    expect(await caseRow(caseId)).toMatchObject({ handler: null, revision: 0 });
    expect(await eventsOf(caseId)).toEqual([]);
  });

  it('answers CASE_ALREADY_CLAIMED to another owner and to the handler repeating the claim', async () => {
    const s = await setup();
    const { caseId } = await caseOf(s, { handler: s.owner });
    const body = claimBody();
    expectError(await claim(s.otherOwner, caseId, body), 'CASE_ALREADY_CLAIMED', 409);
    expect(await receiptOf(body.operationId)).toMatchObject({
      status: 'REJECTED',
      outcomeCode: 'CASE_ALREADY_CLAIMED',
    });
    expectError(await claim(s.owner, caseId), 'CASE_ALREADY_CLAIMED', 409);
    expect(await caseRow(caseId)).toMatchObject({ handler: s.owner.userId, revision: 0 });
  });

  it('answers CASE_CLOSED for a closed case', async () => {
    const s = await setup();
    const { caseId } = await caseOf(s, { status: 'CLOSED' });
    expectError(await claim(s.owner, caseId), 'CASE_CLOSED', 409);
    expect(await caseRow(caseId)).toMatchObject({ handler: null });
  });

  it.each(UNREADABLE)(
    'answers a caller who is %s as the card read does, and stores nothing',
    async (state) => {
      const s = await setup();
      const { caseId, cardId } = await caseOf(s);
      const actor = await workspaceActorIn(s.workspaceId, s.organizationId, state);
      const read = await as(actor.token).get(`/cards/${cardId}`);
      const body = claimBody();
      const response = await claim(actor, caseId, body);
      expect(response.status).toBe(read.status);
      expect((response.body as { code: string }).code).toBe((read.body as { code: string }).code);
      expect(await receiptOf(body.operationId)).toBeUndefined();
      expect(await eventsOf(caseId)).toEqual([]);
    },
  );

  it('answers 401, 403 EMAIL_NOT_VERIFIED, NOT_FOUND for an unknown case and 400 for a malformed ID or body', async () => {
    const s = await setup();
    const { caseId } = await caseOf(s);
    expectError(
      await api().post(`/cases/${caseId}/claim`).send(claimBody()),
      'UNAUTHENTICATED',
      401,
    );
    expectError(await claim(await account(), caseId), 'EMAIL_NOT_VERIFIED', 403);
    expectError(await claim(s.owner, uuidv7()), 'NOT_FOUND', 404);
    expectFields(await claim(s.owner, 'not-an-id'), ['params.caseId']);
    expectFields(await claim(s.owner, caseId, { operationId: uuidv7(), extra: 1 }), ['body.extra']);
  });
});

describe('two claims at once (V-06, AC-24)', () => {
  it('makes one handler and answers the other CASE_ALREADY_CLAIMED, the waiter shown in PostgreSQL', async () => {
    const s = await setup();
    const { caseId } = await caseOf(s);
    const barrier = useBarrier();
    const held = barrier.checkpoint('claim before COMMIT', 'beforeCommit', {
      label: 'case.claim',
    });
    const first = claim(s.owner, caseId);
    await held.reached;
    const second = claim(s.otherOwner, caseId);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.waitEventType).toBe('Lock');
    // Nothing is committed while the first holds the gate.
    expect(await caseRow(caseId)).toMatchObject({ handler: null });
    held.release();

    expectHandled(await first);
    expectError(await second, 'CASE_ALREADY_CLAIMED', 409);
    expect(await caseRow(caseId)).toEqual({ handler: s.owner.userId, revision: 1, status: 'OPEN' });
    expect(await eventsOf(caseId)).toHaveLength(1);
  });
});

describe('transfer (FR-37)', () => {
  it('hands the case to another active Workspace Owner: one TRANSFERRED event, the revision advanced', async () => {
    const s = await setup();
    const { caseId, cardId } = await caseOf(s, { handler: s.owner });
    const answer = expectHandled(
      await transfer(s.owner, caseId, transferBody(s.otherOwner.userId)),
    );
    expect(answer).toEqual({
      caseId,
      cardId,
      handlerUserId: s.otherOwner.userId,
      caseRevision: 1,
    });
    expect(await caseRow(caseId)).toEqual({
      handler: s.otherOwner.userId,
      revision: 1,
      status: 'OPEN',
    });
    expect(await eventsOf(caseId)).toEqual([
      {
        type: 'TRANSFERRED',
        from: s.owner.userId,
        to: s.otherOwner.userId,
        actor: s.owner.userId,
        reason: null,
      },
    ]);
  });

  it.each([
    ['another owner who is not the handler', true],
    ['any owner while nobody handles the case', false],
  ] as const)('refuses %s with NOT_CASE_HANDLER', async (_, handled) => {
    const s = await setup();
    const { caseId } = await caseOf(s, handled ? { handler: s.owner } : {});
    const body = transferBody(s.owner.userId);
    expectError(await transfer(s.otherOwner, caseId, body), 'NOT_CASE_HANDLER', 403);
    expect(await receiptOf(body.operationId)).toMatchObject({
      status: 'REJECTED',
      outcomeCode: 'NOT_CASE_HANDLER',
    });
    expect(await eventsOf(caseId)).toEqual([]);
  });

  it.each([
    ['a workspace member', (s: Setup) => s.member],
    ['the assignee, who is not an owner', (s: Setup) => s.assignee],
    ['an Organization Owner without a workspace episode', (s: Setup) => s.organizationOwner],
  ] as const)('refuses %s with FORBIDDEN', async (_, who) => {
    const s = await setup();
    const { caseId } = await caseOf(s, { handler: s.owner });
    expectError(
      await transfer(who(s), caseId, transferBody(s.otherOwner.userId)),
      'FORBIDDEN',
      403,
    );
  });

  it.each([
    ['a workspace member', (s: Setup) => Promise.resolve(s.member.userId)],
    ['the handler themself', (s: Setup) => Promise.resolve(s.owner.userId)],
    [
      'an owner who is deactivated in the workspace',
      async (s: Setup) =>
        (await workspaceActorIn(s.workspaceId, s.organizationId, 'deactivated in workspace'))
          .userId,
    ],
    [
      'an owner whose organization episode is deactivated, though the workspace one is active',
      async (s: Setup) => {
        const target = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace owner');
        await fixtureClient().query(
          `UPDATE organization_memberships SET status = 'DEACTIVATED', deactivated_at = now()
            WHERE id = $1`,
          [target.episodeId],
        );
        return target.userId;
      },
    ],
    [
      'an owner whose workspace episode ended',
      async (s: Setup) => {
        const target = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace owner');
        await fixtureClient().query(
          `UPDATE workspace_memberships SET status = 'ENDED', end_reason = 'LEFT', ended_at = now()
            WHERE id = $1`,
          [target.workspaceEpisodeId],
        );
        return target.userId;
      },
    ],
    [
      'an owner of another workspace only',
      async (s: Setup) =>
        (await workspaceActorIn(s.workspaceId, s.organizationId, 'other workspace owner')).userId,
    ],
    [
      'an Organization Owner without a workspace episode',
      (s: Setup) => Promise.resolve(s.organizationOwner.userId),
    ],
    ['a user who does not exist', () => Promise.resolve(uuidv7())],
  ] as const)(
    'refuses %s as the target with TRANSFER_TARGET_INVALID on body.toUserId',
    async (_, who) => {
      const s = await setup();
      const { caseId } = await caseOf(s, { handler: s.owner });
      const body = transferBody(await who(s));
      const response = await transfer(s.owner, caseId, body);
      expectError(response, 'TRANSFER_TARGET_INVALID', 409);
      expect((response.body as { errors: { field: string }[] }).errors[0]?.field).toBe(
        'body.toUserId',
      );
      expect(await receiptOf(body.operationId)).toMatchObject({ status: 'REJECTED' });
      expect(await caseRow(caseId)).toMatchObject({ handler: s.owner.userId, revision: 0 });
    },
  );

  it('answers CASE_CLOSED for a closed case and 400 for a missing target', async () => {
    const s = await setup();
    const closed = await caseOf(s, { status: 'CLOSED', handler: s.owner });
    expectError(
      await transfer(s.owner, closed.caseId, transferBody(s.otherOwner.userId)),
      'CASE_CLOSED',
      409,
    );
    const { caseId } = await caseOf(s, { handler: s.owner });
    expectFields(await transfer(s.owner, caseId, { operationId: uuidv7() }), ['body.toUserId']);
  });

  it('answers 401, 403 EMAIL_NOT_VERIFIED, NOT_FOUND for an unknown case and 400 for a malformed ID', async () => {
    const s = await setup();
    const { caseId } = await caseOf(s, { handler: s.owner });
    const body = transferBody(s.otherOwner.userId);
    expectError(await api().post(`/cases/${caseId}/transfer`).send(body), 'UNAUTHENTICATED', 401);
    expectError(await transfer(await account(), caseId, body), 'EMAIL_NOT_VERIFIED', 403);
    expectError(await transfer(s.owner, uuidv7(), body), 'NOT_FOUND', 404);
    expectFields(await transfer(s.owner, 'not-an-id', body), ['params.caseId']);
    expect(await caseRow(caseId)).toMatchObject({ handler: s.owner.userId, revision: 0 });
  });

  it('lets the new handler transfer it back, and the old one no longer', async () => {
    const s = await setup();
    const { caseId } = await caseOf(s, { handler: s.owner });
    expectHandled(await transfer(s.owner, caseId, transferBody(s.otherOwner.userId)));
    expectError(
      await transfer(s.owner, caseId, transferBody(s.otherOwner.userId)),
      'NOT_CASE_HANDLER',
      403,
    );
    expectHandled(await transfer(s.otherOwner, caseId, transferBody(s.owner.userId)));
    expect(await caseRow(caseId)).toMatchObject({ handler: s.owner.userId, revision: 2 });
  });
});

describe('receipts, limit, signals and logs', () => {
  it('answers a duplicate claim with the stored answer and writes one event', async () => {
    const s = await setup();
    const { caseId } = await caseOf(s);
    const body = claimBody();
    const first = expectHandled(await claim(s.owner, caseId, body));
    expect(expectHandled(await claim(s.owner, caseId, body))).toEqual(first);
    expect(await eventsOf(caseId)).toHaveLength(1);
    expect(await caseRow(caseId)).toMatchObject({ revision: 1 });
  });

  it('refuses the same operation ID with another body', async () => {
    const s = await setup();
    const { caseId } = await caseOf(s, { handler: s.owner });
    const operationId = uuidv7();
    expectHandled(await transfer(s.owner, caseId, transferBody(s.otherOwner.userId, operationId)));
    expectError(
      await transfer(s.owner, caseId, transferBody(s.member.userId, operationId)),
      'OPERATION_ID_REUSED',
      409,
    );
  });

  it('counts against card.write: a full limiter answers 429 and stores nothing', async () => {
    const s = await setup();
    const { caseId } = await caseOf(s);
    for (let count = 0; count < 600; count += 1) {
      rateLimiter().consume('card.write', s.owner.userId, 600, 3600);
    }
    const body = claimBody();
    expectLimited(await claim(s.owner, caseId, body), 3600);
    expect(await receiptOf(body.operationId)).toBeUndefined();
    expect(await eventsOf(caseId)).toEqual([]);
  });

  it('signals the card once after the commit, and the board not at all', async () => {
    const s = await setup();
    const { caseId, cardId } = await caseOf(s);
    const spy = jest.spyOn(appGet(RealtimePublisher), 'publish');
    expectHandled(await claim(s.owner, caseId));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[0]).toEqual([{ scope: 'card', id: cardId, boardRevision: null }]);
    spy.mockRestore();
  });

  it('logs IDs and codes only, and the receipt holds IDs and numbers', async () => {
    const s = await setup();
    const { caseId, cardId } = await caseOf(s);
    const mark = logMark();
    const body = claimBody();
    expectHandled(await claim(s.owner, caseId, body));
    expect(logged('card.command', mark)).toMatchObject([
      {
        command: 'case.claim',
        status: 'APPLIED',
        code: 'OK',
        cardId,
        operationId: body.operationId,
        userId: s.owner.userId,
      },
    ]);
    expect(await receiptOf(body.operationId)).toMatchObject({
      commandType: 'case.claim',
      resultRef: { caseId, cardId, handlerUserId: s.owner.userId, caseRevision: 1 },
    });
  });
});

describe('what a case shows is input, not trusted data (FR-36)', () => {
  it('returns the texts of an objection as stored and never logs them', async () => {
    const s = await setup();
    const { caseId } = await caseOf(s, { handler: s.owner });
    const reason = recordSecret(`<b>Reason</b> ${uuidv7()}`);
    await insertDisputeObjection(fixtureClient(), {
      caseId,
      submittedByUserId: s.assignee.userId,
      reason,
      expectedOutcome: recordSecret(`Outcome ${uuidv7()}`),
    });
    const mark = logMark();
    const response = await get(s.otherOwner, caseId);
    expect(
      (response.body as { data: { objections: { reason: string }[] } }).data.objections[0]?.reason,
    ).toBe(reason);
    expect(JSON.stringify(logged('card.command', mark))).not.toContain(reason);
  });
});

// The handler's repair (FR-20, FR-37, AC-38): while a case is open only its handler replaces an
// invalid assignment; nothing else is unfrozen.
describe('the handler repairs an invalid assignment during a case (AC-38)', () => {
  async function held(s: Setup, handler: Actor | null = s.owner) {
    const { caseId, cardId } = await caseOf(s, handler === null ? {} : { handler });
    // The assignee leaves the workspace: the assignment is on hold.
    await fixtureClient().query(
      `UPDATE workspace_memberships SET status = 'ENDED', end_reason = 'LEFT', ended_at = now()
        WHERE id = $1`,
      [s.assignee.workspaceEpisodeId],
    );
    const replacement = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
    return { caseId, cardId, replacement };
  }

  const replaceBody = async (
    actor: Actor,
    cardId: string,
    fields: Record<string, unknown>,
  ): Promise<{ operationId: string } & Record<string, unknown>> => {
    const operationId = uuidv7();
    return {
      operationId,
      expectedVersion: 0,
      contextRef: await cardContextRef(fixtureClient(), actor.userId, cardId, { version: 0 }),
      ...fields,
    };
  };

  const replace = (actor: Actor, cardId: string, body: object): Promise<Response> =>
    as(actor.token).post(`/cards/${cardId}/replace-assignment`).send(body);

  it('applies it: the status and the case stay, the case revision advances, the change names the case', async () => {
    const s = await setup();
    const { caseId, cardId, replacement } = await held(s);
    const revision = await boardRevision(s.boardId);
    const body = await replaceBody(s.owner, cardId, {
      role: 'ASSIGNEE',
      newUserId: replacement.userId,
    });
    const response = await replace(s.owner, cardId, body);
    expect(response.status).toBe(200);
    expect((response.body as { code: string }).code).toBe('OK');

    const [card] = await testDb().prisma.$queryRaw<
      { assignee: string; status: string; version: number }[]
    >`
      SELECT assignee_user_id AS assignee, status::text AS status, version::integer AS version
        FROM cards WHERE id = ${cardId}::uuid`;
    expect(card).toEqual({ assignee: replacement.userId, status: 'TO_DO', version: 1 });
    expect(await caseRow(caseId)).toEqual({ handler: s.owner.userId, revision: 1, status: 'OPEN' });
    const [change] = await testDb().prisma.$queryRaw<
      { previous: string; next: string; reason: string; during: string | null }[]
    >`
      SELECT a.previous_user_id AS previous, a.new_user_id AS next, a.reason::text AS reason,
             a.during_case_id AS during
        FROM card_assignment_changes a JOIN card_changes c ON c.id = a.change_id
       WHERE c.card_id = ${cardId}::uuid AND c.change_type = 'ASSIGNMENT_REPLACED'`;
    expect(change).toEqual({
      previous: s.assignee.userId,
      next: replacement.userId,
      reason: 'MEMBER_LEFT',
      during: caseId,
    });
    expect(await boardRevision(s.boardId)).toBe(revision + 1);
  });

  it('leaves the card frozen for every other command, the handler included', async () => {
    const s = await setup();
    const { cardId, replacement } = await held(s);
    const body = await replaceBody(s.owner, cardId, {
      role: 'ASSIGNEE',
      newUserId: replacement.userId,
    });
    expect((await replace(s.owner, cardId, body)).status).toBe(200);
    // The assignment is valid again, so only the case holds the card.
    const edit = await replaceBody(s.owner, cardId, { title: recordSecret(`New ${uuidv7()}`) });
    expectError(
      await as(s.owner.token)
        .patch(`/cards/${cardId}`)
        .send({
          ...edit,
          expectedVersion: 1,
          contextRef: await cardContextRef(fixtureClient(), s.owner.userId, cardId, { version: 1 }),
        }),
      'CARD_UNDER_CASE',
      409,
    );
  });

  it.each([
    ['an owner who is not the handler', (s: Setup) => s.otherOwner, true],
    ['any owner while nobody handles the case', (s: Setup) => s.owner, false],
  ] as const)(
    'refuses %s with NOT_CASE_HANDLER and stores the refusal',
    async (_, who, handled) => {
      const s = await setup();
      const { caseId, cardId, replacement } = await held(s, handled ? s.owner : null);
      const body = await replaceBody(who(s), cardId, {
        role: 'ASSIGNEE',
        newUserId: replacement.userId,
      });
      expectError(await replace(who(s), cardId, body), 'NOT_CASE_HANDLER', 403);
      expect(await receiptOf(body.operationId)).toMatchObject({
        status: 'REJECTED',
        outcomeCode: 'NOT_CASE_HANDLER',
      });
      expect(await caseRow(caseId)).toMatchObject({ revision: 0 });
    },
  );

  it('refuses a member with FORBIDDEN, before the handler check', async () => {
    const s = await setup();
    const { cardId, replacement } = await held(s);
    const body = await replaceBody(s.member, cardId, {
      role: 'ASSIGNEE',
      newUserId: replacement.userId,
    });
    expectError(await replace(s.member, cardId, body), 'FORBIDDEN', 403);
  });

  it('keeps the rules of the replacement: a role that is not on hold, and a new holder who is not valid', async () => {
    const s = await setup();
    const { caseId, cardId, replacement } = await held(s);
    const reviewer = await replaceBody(s.owner, cardId, {
      role: 'REVIEWER',
      newUserId: replacement.userId,
    });
    expectError(await replace(s.owner, cardId, reviewer), 'REPLACEMENT_NOT_ALLOWED', 409);
    const invalid = await replaceBody(s.owner, cardId, {
      role: 'ASSIGNEE',
      newUserId: s.assignee.userId,
    });
    expectError(await replace(s.owner, cardId, invalid), 'ASSIGNMENT_INVALID', 409);
    expect(await caseRow(caseId)).toMatchObject({ revision: 0 });
  });
});

it('keeps every text of the cases out of the logs', () => {
  expectNoSecretLogged();
});
