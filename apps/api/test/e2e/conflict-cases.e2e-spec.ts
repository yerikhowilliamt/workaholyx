// A command that conflicts with a change that can still be disputed becomes an objection of the
// card's case (System Design §4.8.2 steps 4 and 5, §4.4, §4.8.4), on real PostgreSQL: what is
// stored, who is told, what the card refuses while the case is open, and what a replay, a rollback
// and two commands at the card's gate leave behind.
import type { Response } from 'supertest';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { RealtimePublisher } from '../../src/modules/realtime/realtime-publisher';
import { waitUntilBlocked } from '../support/barrier';
import {
  appGet,
  as,
  expectCommentRecorded,
  expectError,
  expectNoSecretLogged,
  expectRecorded,
  fixtureClient,
  idleInTransactionPid,
  logged,
  logMark,
  lockWaiterPid,
  ownedWorkspace,
  recordSecret,
  setupGovernanceApp,
  testDb,
  uniqueBoardName,
  useBarrier,
  useTransactionHooks,
  type WorkspaceActor,
  workspaceActorIn,
} from '../support/governance-app';
import {
  cardContextRef,
  commentContextRef,
  insertBoard,
  insertDisputeCase,
  insertDisputeDecision,
  setChangeWindow,
} from '../support/fixtures';

jest.setTimeout(30_000);

setupGovernanceApp();

interface Setup {
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly boardId: string;
  readonly owner: WorkspaceActor;
  /** A second effective Workspace Owner, so a proposer who is an owner leaves one to tell. */
  readonly otherOwner: WorkspaceActor;
  readonly assignee: WorkspaceActor;
  readonly reviewer: WorkspaceActor;
}

const makeEligible = (actor: WorkspaceActor) =>
  fixtureClient().query('UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1', [
    actor.workspaceEpisodeId,
  ]);

/** Ends the person's membership of the workspace, which puts their assignments on hold. */
const leave = (actor: WorkspaceActor) =>
  fixtureClient().query(
    `UPDATE workspace_memberships SET status = 'ENDED', end_reason = 'LEFT', ended_at = now() WHERE id = $1`,
    [actor.workspaceEpisodeId],
  );
const newMember = async (s: Setup) => {
  const member = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
  await makeEligible(member);
  return member;
};

/** An active workspace with review required, two owners, an assignee, a reviewer and a board. */
async function setup(): Promise<Setup> {
  const { organizationId, workspaceId, owner } = await ownedWorkspace();
  await makeEligible(owner);
  const otherOwner = await workspaceActorIn(workspaceId, organizationId, 'workspace owner');
  const assignee = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  const reviewer = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  await makeEligible(reviewer);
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
  };
}

async function newCard(s: Setup): Promise<string> {
  const response = await as(s.owner.token)
    .post(`/boards/${s.boardId}/cards`)
    .send({
      operationId: uuidv7(),
      title: recordSecret(`Card ${uuidv7()}`),
      assigneeUserId: s.assignee.userId,
      reviewerUserId: s.reviewer.userId,
    });
  expect(response.status).toBe(200);
  return (response.body as { data: { cardId: string } }).data.cardId;
}

interface Actor {
  token: string;
  userId: string;
}

interface Sent {
  readonly operationId: string;
  readonly body: Record<string, unknown>;
}

const cancelFields = () => ({ reason: recordSecret(`Reason ${uuidv7()}`) });
const submitFields = () => ({ workSummary: recordSecret(`Summary ${uuidv7()}`) });

/** A command body based on `version`, with the token `actor` would hold for that version. */
async function bodyOf(
  actor: Actor,
  cardId: string,
  version: number,
  fields: Record<string, unknown> = {},
): Promise<Sent> {
  const operationId = uuidv7();
  return {
    operationId,
    body: {
      operationId,
      expectedVersion: version,
      contextRef: await cardContextRef(fixtureClient(), actor.userId, cardId, { version }),
      ...fields,
    },
  };
}

const post = (actor: Actor, cardId: string, route: string, sent: Sent): Promise<Response> =>
  as(actor.token)
    .post(`/cards/${cardId}/${route}`)
    .send(sent.body)
    .then((response) => response);

const patch = (actor: Actor, cardId: string, sent: Sent): Promise<Response> =>
  as(actor.token).patch(`/cards/${cardId}`).send(sent.body);

/** Applies a step by its holder at the card's current version and expects it to run. */
async function step(actor: Actor, cardId: string, route: string, fields = {}): Promise<void> {
  const { version } = await cardRow(cardId);
  const response = await post(actor, cardId, route, await bodyOf(actor, cardId, version, fields));
  expect(response.status).toBe(200);
  expect((response.body as { code: string }).code).toBe('OK');
}

async function edit(actor: Actor, cardId: string, version: number, fields: object) {
  return patch(actor, cardId, await bodyOf(actor, cardId, version, fields as never));
}

interface CardRow {
  readonly status: string;
  readonly version: number;
}

async function cardRow(cardId: string): Promise<CardRow> {
  const [row] = await testDb().prisma.$queryRaw<CardRow[]>`
    SELECT status::text AS status, version::integer AS version
      FROM cards WHERE id = ${cardId}::uuid`;
  if (row === undefined) throw new Error('No such card.');
  return row;
}

async function boardRevision(boardId: string): Promise<number> {
  const [row] = await testDb().prisma.$queryRaw<{ revision: number }[]>`
    SELECT board_revision::integer AS revision FROM boards WHERE id = ${boardId}::uuid`;
  return row?.revision ?? -1;
}

interface ChangeRow {
  readonly id: string;
  readonly type: string;
  readonly actor: string;
  readonly finality: string;
}

/** The newest change of the card. */
async function lastChange(cardId: string): Promise<ChangeRow> {
  const change = (await changesOf(cardId)).at(-1);
  if (change === undefined) throw new Error('The card has no change.');
  return change;
}

async function changesOf(cardId: string): Promise<ChangeRow[]> {
  return testDb().prisma.$queryRaw<ChangeRow[]>`
    SELECT id, change_type::text AS type, actor_user_id AS actor, finality::text AS finality
      FROM card_changes WHERE card_id = ${cardId}::uuid ORDER BY sequence`;
}

interface CaseRow {
  readonly id: string;
  readonly origin: string;
  readonly status: string;
  readonly revision: number;
}

async function casesOf(cardId: string): Promise<CaseRow[]> {
  return testDb().prisma.$queryRaw<CaseRow[]>`
    SELECT id, origin::text AS origin, status::text AS status, case_revision::integer AS revision
      FROM dispute_cases WHERE card_id = ${cardId}::uuid ORDER BY created_at, id`;
}

interface ObjectionRow {
  readonly id: string;
  readonly caseId: string;
  readonly kind: string;
  readonly target: string;
  readonly by: string;
  readonly status: string;
  readonly proposed: { command: string } & Record<string, unknown>;
  readonly contextRef: string | null;
  readonly registeredAt: Date;
}

async function objectionsOf(cardId: string): Promise<ObjectionRow[]> {
  return testDb().prisma.$queryRaw<ObjectionRow[]>`
    SELECT o.id, o.case_id AS "caseId", o.kind::text AS kind, o.target_change_id AS target,
           o.submitted_by_user_id AS by, o.status::text AS status,
           o.proposed_command AS proposed, o.observed_context_ref AS "contextRef",
           o.registered_at AS "registeredAt"
      FROM dispute_objections o JOIN dispute_cases d ON d.id = o.case_id
     WHERE d.card_id = ${cardId}::uuid ORDER BY o.created_at, o.id`;
}

async function receiptOf(operationId: string): Promise<Record<string, unknown> | undefined> {
  const [row] = await testDb().prisma.$queryRaw<Record<string, unknown>[]>`
    SELECT status::text AS status, outcome_code AS "outcomeCode", result_ref AS "resultRef"
      FROM operation_receipts WHERE id = ${operationId}::uuid`;
  return row;
}

interface Told {
  readonly event: string;
  readonly to: string;
  readonly key: string;
}

/** The case notifications of a card, by event and recipient, with their dedupe keys. */
async function toldOf(cardId: string): Promise<Told[]> {
  return testDb().prisma.$queryRaw<Told[]>`
    SELECT event_type::text AS event, recipient_user_id AS "to", dedupe_key AS key
      FROM notifications
     WHERE card_id = ${cardId}::uuid AND event_type IN ('CONFLICT_WARNING', 'CONFLICT_DETECTED')
     ORDER BY event_type, recipient_user_id`;
}

const sorted = (told: readonly Told[]) => told.map(({ event, to }) => `${event}:${to}`).sort();

/** Starts the card (assignee, v1) and records a cancellation from version 0: one open case. */
async function openedCase(s: Setup): Promise<{
  cardId: string;
  started: ChangeRow;
  recorded: ReturnType<typeof expectRecorded>;
  operationId: string;
  sent: Sent;
}> {
  const cardId = await newCard(s);
  await step(s.assignee, cardId, 'start');
  const started = await lastChange(cardId);
  const sent = await bodyOf(s.owner, cardId, 0, cancelFields());
  const recorded = expectRecorded(await post(s.owner, cardId, 'cancel', sent));
  return { cardId, started, recorded, operationId: sent.operationId, sent };
}

// ---------------------------------------------------------------------------------------------

describe('step 4: a conflict with a change that can still be disputed is recorded', () => {
  it('records approve against a request for revision of the same reviewer (V-03)', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    for (const [who, route, fields] of [
      [s.assignee, 'start', {}],
      [s.assignee, 'submit', submitFields()],
      [s.reviewer, 'begin-review', {}],
    ] as const) {
      await step(who, cardId, route, fields);
    }
    await step(s.reviewer, cardId, 'request-revision', cancelFields());
    const target = await lastChange(cardId);
    expect(target.type).toBe('REVISION_REQUESTED');
    const revision = await boardRevision(s.boardId);

    const sent = await bodyOf(s.reviewer, cardId, 3);
    const data = expectRecorded(await post(s.reviewer, cardId, 'approve', sent));

    expect(Object.keys(data).sort()).toEqual(['caseId', 'cardId', 'objectionId', 'version'].sort());
    expect(data).toMatchObject({ cardId, version: 4 });
    expect(await cardRow(cardId)).toEqual({ status: 'IN_PROGRESS', version: 4 });
    const [kase] = await casesOf(cardId);
    expect(kase).toMatchObject({ id: data.caseId, origin: 'AUTOMATIC_CONFLICT', status: 'OPEN' });
    const [objection] = await objectionsOf(cardId);
    expect(objection).toMatchObject({
      id: data.objectionId,
      caseId: data.caseId,
      kind: 'CONFLICT_PROPOSAL',
      target: target.id,
      by: s.reviewer.userId,
      status: 'ACCEPTED',
      proposed: { command: 'card.approve', expectedVersion: 3 },
      contextRef: sent.body.contextRef,
    });
    expect(objection?.proposed).not.toHaveProperty('operationId');
    expect(objection?.proposed).not.toHaveProperty('contextRef');
    expect((await changesOf(cardId)).at(-1)?.finality).toBe('UNDER_CASE');
    expect(await boardRevision(s.boardId)).toBe(revision + 1);
    // The proposer is the reviewer, who is also the target's actor: nobody is warned (V-03).
    expect(sorted(await toldOf(cardId))).toEqual(
      [`CONFLICT_DETECTED:${s.owner.userId}`, `CONFLICT_DETECTED:${s.otherOwner.userId}`].sort(),
    );
  });

  it('records a submission against a title edit: a submission locks the metadata', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await step(s.assignee, cardId, 'start');
    expect(
      (await edit(s.owner, cardId, 1, { title: recordSecret(`Title ${uuidv7()}`) })).status,
    ).toBe(200);
    const target = await lastChange(cardId);

    const data = expectRecorded(
      await post(s.assignee, cardId, 'submit', await bodyOf(s.assignee, cardId, 1, submitFields())),
    );

    expect((await objectionsOf(cardId))[0]).toMatchObject({
      id: data.objectionId,
      target: target.id,
      by: s.assignee.userId,
    });
    expect((await cardRow(cardId)).status).toBe('IN_PROGRESS');
    expect(await toldOf(cardId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: 'CONFLICT_WARNING', to: s.owner.userId }),
      ]),
    );
  });

  it.each([
    ['title', 'Another title', 'A third title'],
    ['description', 'Another description', 'A third description'],
    ['priority', 'HIGH', 'LOW'],
    ['dueAt', '2031-01-02T03:04:05.000Z', '2032-01-02T03:04:05.000Z'],
  ] as const)('records an edit of %s based before an edit of it', async (field, value, other) => {
    const s = await setup();
    const cardId = await newCard(s);
    expect((await edit(s.owner, cardId, 0, { [field]: value })).status).toBe(200);
    const target = await lastChange(cardId);

    const data = expectRecorded(await edit(s.otherOwner, cardId, 0, { [field]: other }));

    expect((await objectionsOf(cardId))[0]).toMatchObject({
      id: data.objectionId,
      target: target.id,
    });
    expect((await objectionsOf(cardId))[0]?.proposed).toEqual({
      command: 'card.edit-metadata',
      expectedVersion: 0,
      [field]: other,
    });
  });

  it('records a command that is invalid now only because of a change since its base', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await step(s.assignee, cardId, 'start');
    await step(s.assignee, cardId, 'submit', submitFields());
    const submitted = (await changesOf(cardId)).find((change) => change.type === 'SUBMITTED');

    // Editable at its base (to do) and still after the start; locked only by the submission, which
    // is the change the edit conflicts with (System Design §4.8.2 step 4: the change that made the
    // command invalid, not the first status move after its base).
    const data = expectRecorded(
      await edit(s.owner, cardId, 0, { title: recordSecret(`Late ${uuidv7()}`) }),
    );

    expect((await objectionsOf(cardId))[0]).toMatchObject({
      id: data.objectionId,
      target: submitted?.id,
      by: s.owner.userId,
    });
    expect(await toldOf(cardId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: 'CONFLICT_WARNING', to: s.assignee.userId }),
      ]),
    );
  });

  it('answers the refusal of its own base when the command was invalid there already', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await step(s.assignee, cardId, 'start');
    // The reviewer's view is the to-do card: an approval was never allowed from it, so it is
    // refused on its own and records nothing, although the start overlaps its status.
    const sent = await bodyOf(s.reviewer, cardId, 0);
    expectError(
      await post(s.reviewer, cardId, 'approve', sent),
      'CARD_TRANSITION_NOT_ALLOWED',
      409,
    );
    expect(await receiptOf(sent.operationId)).toMatchObject({
      status: 'REJECTED',
      outcomeCode: 'CARD_TRANSITION_NOT_ALLOWED',
    });
    expect(await casesOf(cardId)).toEqual([]);
    await step(s.assignee, cardId, 'submit', submitFields());
  });

  it("targets the cancellation, not the other role's replacement, for a reviewer replacement", async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await leave(s.assignee);
    await leave(s.reviewer);
    const [first, second] = [await newMember(s), await newMember(s)];
    const replace = (role: string, userId: string, version: number) =>
      bodyOf(s.owner, cardId, version, { role, newUserId: userId });
    expect(
      (
        await post(
          s.owner,
          cardId,
          'replace-assignment',
          await replace('ASSIGNEE', first.userId, 0),
        )
      ).status,
    ).toBe(200);
    await step(s.owner, cardId, 'cancel', cancelFields());
    const cancelled = await lastChange(cardId);

    // Held and replaceable at its base; a finished card holds nothing now.
    const data = expectRecorded(
      await post(
        s.owner,
        cardId,
        'replace-assignment',
        await replace('REVIEWER', second.userId, 0),
      ),
    );

    expect((await objectionsOf(cardId))[0]).toMatchObject({
      id: data.objectionId,
      target: cancelled.id,
    });
  });

  it('targets the replacement that made the new holder invalid', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await leave(s.assignee);
    await leave(s.reviewer);
    const person = await newMember(s);
    const asAssignee = await bodyOf(s.owner, cardId, 0, {
      role: 'ASSIGNEE',
      newUserId: person.userId,
    });
    expect((await post(s.owner, cardId, 'replace-assignment', asAssignee)).status).toBe(200);
    const replaced = await lastChange(cardId);

    // Valid at its base; invalid now because the person is the assignee (self-review).
    const asReviewer = await bodyOf(s.owner, cardId, 0, {
      role: 'REVIEWER',
      newUserId: person.userId,
    });
    const data = expectRecorded(await post(s.owner, cardId, 'replace-assignment', asReviewer));

    expect((await objectionsOf(cardId))[0]).toMatchObject({
      id: data.objectionId,
      target: replaced.id,
    });
  });

  it('targets the earliest of the overlapping changes', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    expect((await edit(s.owner, cardId, 0, { priority: 'HIGH' })).status).toBe(200);
    expect((await edit(s.owner, cardId, 1, { priority: 'LOW' })).status).toBe(200);
    const [, first, second] = await changesOf(cardId);

    expectRecorded(await edit(s.otherOwner, cardId, 0, { priority: 'NORMAL' }));

    expect((await objectionsOf(cardId))[0]?.target).toBe(first?.id);
    expect((await changesOf(cardId)).map((change) => change.finality)).toEqual([
      'OPEN',
      'UNDER_CASE',
      'OPEN',
    ]);
    expect(second?.finality).toBe('OPEN');
  });

  it('stores the proposal and the case with the time the window was judged', async () => {
    const s = await setup();
    const { cardId, operationId, started } = await openedCase(s);
    const [kase] = await casesOf(cardId);
    const [objection] = await objectionsOf(cardId);
    expect(kase).toMatchObject({ origin: 'AUTOMATIC_CONFLICT', status: 'OPEN', revision: 0 });
    // Compared with the database's clock, which sampled it, not with Node's (see the gate case below).
    const [clock] = await testDb().prisma.$queryRaw<{ now: Date }[]>`
      SELECT clock_timestamp() AS now`;
    expect(objection?.registeredAt.getTime()).toBeLessThanOrEqual(clock?.now.getTime() ?? 0);
    expect(objection?.target).toBe(started.id);
    expect(objection?.proposed.command).toBe('card.cancel');
    expect(await receiptOf(operationId)).toMatchObject({
      status: 'DISPUTE_RECORDED',
      outcomeCode: 'DISPUTE_RECORDED',
    });
  });
});

describe('the case a second conflict joins', () => {
  it('joins the open case, advances its revision and not the board revision again', async () => {
    const s = await setup();
    const { cardId, recorded } = await openedCase(s);
    const revision = await boardRevision(s.boardId);

    // The card is frozen for a command that applies, but a conflicting one still registers.
    const joined = expectRecorded(
      await post(
        s.otherOwner,
        cardId,
        'cancel',
        await bodyOf(s.otherOwner, cardId, 0, cancelFields()),
      ),
    );

    expect(joined.caseId).toBe(recorded.caseId);
    expect(joined.objectionId).not.toBe(recorded.objectionId);
    expect(await casesOf(cardId)).toEqual([expect.objectContaining({ revision: 1 })]);
    expect((await objectionsOf(cardId)).map((o) => o.by)).toEqual([
      s.owner.userId,
      s.otherOwner.userId,
    ]);
    expect(await boardRevision(s.boardId)).toBe(revision);
  });

  it('tells the target actor and every active owner but never the proposer', async () => {
    const s = await setup();
    const { cardId, recorded } = await openedCase(s);

    // The proposer is an owner: the other owner is told, the organization owner (no workspace
    // episode) is not, and the target's actor, the assignee, is warned.
    expect(sorted(await toldOf(cardId))).toEqual(
      [`CONFLICT_DETECTED:${s.otherOwner.userId}`, `CONFLICT_WARNING:${s.assignee.userId}`].sort(),
    );
    const keys = (await toldOf(cardId)).map((told) => told.key).sort();
    expect(keys).toEqual(
      [
        `CONFLICT_DETECTED:${recorded.objectionId}`,
        `CONFLICT_WARNING:${recorded.objectionId}`,
      ].sort(),
    );
    expect(
      (
        await testDb().prisma.$queryRaw<{ id: string | null }[]>`
        SELECT dispute_case_id AS id FROM notifications WHERE dedupe_key LIKE ${`%:${recorded.objectionId}`}`
      ).every((row) => row.id === recorded.caseId),
    ).toBe(true);
  });
});

describe('step 5: a change that can no longer be disputed', () => {
  async function started(s: Setup) {
    const cardId = await newCard(s);
    await step(s.assignee, cardId, 'start');
    return { cardId, change: await lastChange(cardId) };
  }
  const past = () => new Date(Date.now() - 60_000);

  it.each(['FINAL', 'RESOLVED', 'SUPERSEDED'] as const)(
    'refuses with STALE_FINAL when the overlapping change is %s, stores it and records nothing',
    async (finality) => {
      const s = await setup();
      const { cardId, change } = await started(s);
      await setChangeWindow(fixtureClient(), change.id, {
        finality,
        disputeClosesAt: past(),
        anchorVerified: true,
      });
      const sent = await bodyOf(s.owner, cardId, 0, cancelFields());
      expectError(await post(s.owner, cardId, 'cancel', sent), 'STALE_FINAL', 409);
      expect(await receiptOf(sent.operationId)).toMatchObject({
        status: 'REJECTED',
        outcomeCode: 'STALE_FINAL',
      });
      expect(await casesOf(cardId)).toEqual([]);
      expect(await objectionsOf(cardId)).toEqual([]);
    },
  );

  it('refuses a window that closed with a verified anchor and records when the anchor is not verified', async () => {
    const s = await setup();
    const verified = await started(s);
    await setChangeWindow(fixtureClient(), verified.change.id, {
      disputeClosesAt: past(),
      anchorVerified: true,
    });
    expectError(
      await post(
        s.owner,
        verified.cardId,
        'cancel',
        await bodyOf(s.owner, verified.cardId, 0, cancelFields()),
      ),
      'STALE_FINAL',
      409,
    );

    // ADR-0005: a time the chain has not confirmed counts as open.
    const open = await started(s);
    await setChangeWindow(fixtureClient(), open.change.id, {
      disputeClosesAt: past(),
      anchorVerified: false,
    });
    expectRecorded(
      await post(
        s.owner,
        open.cardId,
        'cancel',
        await bodyOf(s.owner, open.cardId, 0, cancelFields()),
      ),
    );
  });

  it('judges the window at the time of registration: a window still open records', async () => {
    const s = await setup();
    const { cardId, change } = await started(s);
    await setChangeWindow(fixtureClient(), change.id, {
      disputeClosesAt: new Date(Date.now() + 60_000),
      anchorVerified: true,
    });
    expectRecorded(
      await post(s.owner, cardId, 'cancel', await bodyOf(s.owner, cardId, 0, cancelFields())),
    );
  });
});

describe('a refusal of step 1 is never a conflict', () => {
  it('answers FORBIDDEN to a caller who may not cancel, with a stale base, and records nothing', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await step(s.assignee, cardId, 'start');
    const sent = await bodyOf(s.assignee, cardId, 0, cancelFields());
    expectError(await post(s.assignee, cardId, 'cancel', sent), 'FORBIDDEN', 403);
    expect(await casesOf(cardId)).toEqual([]);
  });

  it('answers BOARD_ARCHIVED on an archived board', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await step(s.assignee, cardId, 'start');
    await fixtureClient().query(
      `UPDATE boards SET status = 'ARCHIVED', archived_at = now(), archived_by_user_id = $2 WHERE id = $1`,
      [s.boardId, s.owner.userId],
    );
    expectError(
      await post(s.owner, cardId, 'cancel', await bodyOf(s.owner, cardId, 0, cancelFields())),
      'BOARD_ARCHIVED',
      409,
    );
    expect(await casesOf(cardId)).toEqual([]);
  });

  it('answers ASSIGNMENT_ON_HOLD for an edit of a held card that overlaps a change since its base', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    expect((await edit(s.owner, cardId, 0, { title: recordSecret(`T ${uuidv7()}`) })).status).toBe(
      200,
    );
    await fixtureClient().query(
      `UPDATE workspace_memberships SET status = 'ENDED', end_reason = 'LEFT', ended_at = now() WHERE id = $1`,
      [s.assignee.workspaceEpisodeId],
    );
    expectError(
      await edit(s.owner, cardId, 0, { title: recordSecret(`U ${uuidv7()}`) }),
      'ASSIGNMENT_ON_HOLD',
      409,
    );
    expect(await casesOf(cardId)).toEqual([]);
  });
});

describe('an open case freezes the card (FR-39)', () => {
  it('refuses a command that would apply with CARD_UNDER_CASE, stores it, and still takes comments', async () => {
    const s = await setup();
    const { cardId } = await openedCase(s);
    const { version } = await cardRow(cardId);

    const refused: [Actor, string, Record<string, unknown>][] = [
      [s.assignee, 'submit', submitFields()],
      [s.owner, 'cancel', cancelFields()],
    ];
    for (const [who, route, fields] of refused) {
      const sent = await bodyOf(who, cardId, version, fields);
      expectError(await post(who, cardId, route, sent), 'CARD_UNDER_CASE', 409);
      expect(await receiptOf(sent.operationId)).toMatchObject({
        status: 'REJECTED',
        outcomeCode: 'CARD_UNDER_CASE',
      });
    }
    // A replacement is the one command a case allows, to its handler only (FR-37, System Design
    // §4.5): an owner who is not the handler, here while nobody handles the case, answers
    // NOT_CASE_HANDLER and not the freeze.
    const replace = await bodyOf(s.owner, cardId, version, {
      role: 'ASSIGNEE',
      newUserId: s.reviewer.userId,
    });
    expectError(
      await post(s.owner, cardId, 'replace-assignment', replace),
      'NOT_CASE_HANDLER',
      403,
    );
    expect(await receiptOf(replace.operationId)).toMatchObject({
      status: 'REJECTED',
      outcomeCode: 'NOT_CASE_HANDLER',
    });
    const metadata = await bodyOf(s.owner, cardId, version, { priority: 'HIGH' });
    expectError(await patch(s.owner, cardId, metadata), 'CARD_UNDER_CASE', 409);
    const moved = await as(s.owner.token)
      .post(`/cards/${cardId}/move`)
      .send({
        operationId: uuidv7(),
        boardRevision: await boardRevision(s.boardId),
        previousCardId: null,
        nextCardId: null,
      });
    expectError(moved, 'CARD_UNDER_CASE', 409);
    expect(await cardRow(cardId)).toEqual({ status: 'IN_PROGRESS', version });

    const comment = await as(s.assignee.token)
      .post(`/cards/${cardId}/comments`)
      .send({ operationId: uuidv7(), body: recordSecret(`Comment ${uuidv7()}`) });
    expect(comment.status).toBe(200);
  });
});

describe('the freeze reaches a replacement that would apply, unless the handler makes it (FR-37)', () => {
  it('refuses a valid replacement of a held assignee by an owner who is not the handler with NOT_CASE_HANDLER', async () => {
    const s = await setup();
    const { cardId } = await openedCase(s);
    await leave(s.assignee);
    const { version } = await cardRow(cardId);
    const sent = await bodyOf(s.owner, cardId, version, {
      role: 'ASSIGNEE',
      newUserId: (await newMember(s)).userId,
    });

    expectError(await post(s.owner, cardId, 'replace-assignment', sent), 'NOT_CASE_HANDLER', 403);
    expect(await receiptOf(sent.operationId)).toMatchObject({
      status: 'REJECTED',
      outcomeCode: 'NOT_CASE_HANDLER',
    });
    expect((await cardRow(cardId)).version).toBe(version);
  });
});

describe('the freeze reaches a command that did not conflict', () => {
  it('refuses a command based before the case that wrote other elements, and stores it', async () => {
    const s = await setup();
    const { cardId } = await openedCase(s);

    // Both are based on the to-do card, before the start the case is about: step 3 runs them, so
    // only the freeze stops them.
    const metadata = await bodyOf(s.owner, cardId, 0, { priority: 'HIGH' });
    expectError(await patch(s.owner, cardId, metadata), 'CARD_UNDER_CASE', 409);
    expect(await receiptOf(metadata.operationId)).toMatchObject({ status: 'REJECTED' });
    const replace = await bodyOf(s.owner, cardId, 0, {
      role: 'ASSIGNEE',
      newUserId: s.reviewer.userId,
    });
    expectError(
      await post(s.owner, cardId, 'replace-assignment', replace),
      'NOT_CASE_HANDLER',
      403,
    );
    expect(await objectionsOf(cardId)).toHaveLength(1);
  });
});

describe('a resolution is never disputed', () => {
  it('answers STALE_REFRESH when the only change the command overlaps is a resolution', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const sent = await bodyOf(s.owner, cardId, 0, cancelFields());
    const client = fixtureClient();
    const { caseId } = await insertDisputeCase(client, {
      cardId,
      status: 'CLOSED',
      closedAt: new Date(),
    });
    const decisionId = uuidv7();
    await client.query('BEGIN');
    try {
      // The change and its decision name each other: the deferred keys allow it until COMMIT.
      await client.query(
        `INSERT INTO card_changes (id, card_id, sequence, change_type, actor_user_id, decision_id,
           base_card_version, resulting_card_version, persisted_at, dispute_closes_at, finality)
         VALUES ($1, $2, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM card_changes WHERE card_id = $2),
           'RESOLUTION_APPLIED', $3, $4, 0, 1, now(), NULL, 'NOT_APPLICABLE')`,
        [uuidv7(), cardId, s.owner.userId, decisionId],
      );
      await insertDisputeDecision(client, {
        id: decisionId,
        caseId,
        decidedByUserId: s.owner.userId,
      });
      await client.query('UPDATE cards SET version = 1 WHERE id = $1', [cardId]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }

    expectError(await post(s.owner, cardId, 'cancel', sent), 'STALE_REFRESH', 409);
    expect(await receiptOf(sent.operationId)).toMatchObject({
      status: 'REJECTED',
      outcomeCode: 'STALE_REFRESH',
    });
    expect(await objectionsOf(cardId)).toEqual([]);
  });
});

describe('the stored answer of a recorded conflict', () => {
  it('reconciles as DISPUTE_RECORDED and replays unchanged after the case closed', async () => {
    const s = await setup();
    const { cardId, recorded, operationId, sent } = await openedCase(s);

    const reconciled = await as(s.owner.token)
      .post(`/operations/${operationId}/reconcile`)
      .send({});
    expect(reconciled.status).toBe(200);
    expect((reconciled.body as { data: unknown }).data).toMatchObject({
      operationId,
      status: 'DISPUTE_RECORDED',
      outcomeCode: 'DISPUTE_RECORDED',
      resultRef: { cardId, caseId: recorded.caseId, objectionId: recorded.objectionId },
    });

    await fixtureClient().query(
      `UPDATE dispute_cases SET status = 'CLOSED', closed_at = now() WHERE id = $1`,
      [recorded.caseId],
    );
    expect(expectRecorded(await post(s.owner, cardId, 'cancel', sent))).toEqual(recorded);
    expect(await objectionsOf(cardId)).toHaveLength(1);
  });

  it('replays the same answer for the same request and stores one objection', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await step(s.assignee, cardId, 'start');
    const sent = await bodyOf(s.owner, cardId, 0, cancelFields());
    const first = expectRecorded(await post(s.owner, cardId, 'cancel', sent));
    const spy = jest.spyOn(appGet(RealtimePublisher), 'publish');
    const second = expectRecorded(await post(s.owner, cardId, 'cancel', sent));
    expect(second).toEqual(first);
    expect(await objectionsOf(cardId)).toHaveLength(1);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('refuses the same ID with another payload as OPERATION_ID_REUSED', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await step(s.assignee, cardId, 'start');
    const sent = await bodyOf(s.owner, cardId, 0, cancelFields());
    expectRecorded(await post(s.owner, cardId, 'cancel', sent));
    const changed = { ...sent, body: { ...sent.body, reason: recordSecret(`Other ${uuidv7()}`) } };
    expectError(await post(s.owner, cardId, 'cancel', changed), 'OPERATION_ID_REUSED', 409);
    expect(await objectionsOf(cardId)).toHaveLength(1);
  });

  it('leaves no case, objection, notification or receipt when the transaction fails', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await step(s.assignee, cardId, 'start');
    const revision = await boardRevision(s.boardId);
    const sent = await bodyOf(s.owner, cardId, 0, cancelFields());
    useTransactionHooks({
      beforeCommit: (event) => {
        if (event.label === 'card.cancel') throw new Error('Fails on purpose.');
      },
    });
    const spy = jest.spyOn(appGet(RealtimePublisher), 'publish');
    expectError(await post(s.owner, cardId, 'cancel', sent), 'INTERNAL_ERROR', 500);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    expect(await casesOf(cardId)).toEqual([]);
    expect(await objectionsOf(cardId)).toEqual([]);
    expect(await toldOf(cardId)).toEqual([]);
    expect(await receiptOf(sent.operationId)).toBeUndefined();
    expect((await changesOf(cardId)).at(-1)?.finality).toBe('OPEN');
    expect(await boardRevision(s.boardId)).toBe(revision);
  });

  it('signals the board, the card and the notified people once, after the commit', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await step(s.assignee, cardId, 'start');
    const spy = jest.spyOn(appGet(RealtimePublisher), 'publish');
    expectRecorded(
      await post(s.owner, cardId, 'cancel', await bodyOf(s.owner, cardId, 0, cancelFields())),
    );
    const scopes = spy.mock.calls.flatMap(([signals]) => signals.map(({ scope }) => scope));
    expect([...new Set(scopes)].sort()).toEqual(['board', 'card', 'notifications']);
    spy.mockRestore();
  });

  it('logs IDs and codes only', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await step(s.assignee, cardId, 'start');
    const mark = logMark();
    const sent = await bodyOf(s.owner, cardId, 0, cancelFields());
    expectRecorded(await post(s.owner, cardId, 'cancel', sent));
    expect(logged('card.command', mark)).toMatchObject([
      {
        command: 'card.cancel',
        status: 'DISPUTE_RECORDED',
        code: 'DISPUTE_RECORDED',
        cardId,
        operationId: sent.operationId,
      },
    ]);
    const stored = await testDb().prisma.$queryRaw<{ found: number }[]>`
      SELECT count(*)::integer AS found FROM operation_receipts
       WHERE result_ref::text LIKE ${`%${String(sent.body.reason)}%`}`;
    expect(stored[0]?.found).toBe(0);
  });
});

describe('two conflicts at the card gate', () => {
  it('give one case: the second waits for the card, then joins it', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await step(s.assignee, cardId, 'start');
    const barrier = useBarrier();
    const held = barrier.checkpoint('cancel before COMMIT', 'beforeCommit', {
      label: 'card.cancel',
    });
    const first = post(s.owner, cardId, 'cancel', await bodyOf(s.owner, cardId, 0, cancelFields()));
    await held.reached;
    const second = post(
      s.otherOwner,
      cardId,
      'cancel',
      await bodyOf(s.otherOwner, cardId, 0, cancelFields()),
    );
    const waiter = await lockWaiterPid();
    const wait = await waitUntilBlocked(testDb().prisma, waiter);
    expect(wait.waitEventType).toBe('Lock');
    // The database's own clock: the registration time is sampled there, and the clocks of Node and of
    // the database container differ by tens of milliseconds under load.
    const [clock] = await testDb().prisma.$queryRaw<{ now: Date }[]>`
      SELECT clock_timestamp() AS now`;
    const releasedAt = clock?.now.getTime() ?? Number.POSITIVE_INFINITY;
    held.release();

    const answers = [expectRecorded(await first), expectRecorded(await second)];
    expect(new Set(answers.map((answer) => answer.caseId)).size).toBe(1);
    expect(await casesOf(cardId)).toEqual([expect.objectContaining({ revision: 1 })]);
    const objections = await objectionsOf(cardId);
    expect(objections).toHaveLength(2);
    // The time is sampled after the locks (§4.4): the waiter registers after the holder released.
    expect(objections[1]?.registeredAt.getTime()).toBeGreaterThanOrEqual(releasedAt);
  });

  // FR-31 and the partial unique index of open cases (ERD §5.2) from two different doors, a
  // comment edit and a manual dispute, each held before COMMIT while the other waits for the card's
  // chain. A comment edit holds the board FOR SHARE, so its conflict is run again under the board
  // FOR UPDATE (System Design §4.8.3); whichever commits first opens the case, the other joins it.
  /** A started card with a comment edited from another tab, and the two requests that race. */
  async function twoDoors() {
    const s = await setup();
    const cardId = await newCard(s);
    await step(s.assignee, cardId, 'start');
    const started = await lastChange(cardId);
    const commented = await as(s.assignee.token)
      .post(`/cards/${cardId}/comments`)
      .send({ operationId: uuidv7(), body: recordSecret(`Comment ${uuidv7()}`) });
    expect(commented.status).toBe(200);
    const { commentId } = (commented.body as { data: { commentId: string } }).data;
    // The author's view of version 1, then an edit from another tab: a change that can still be
    // disputed, which the edit from version 1 conflicts with.
    const fromVersionOne = {
      operationId: uuidv7(),
      expectedVersionNo: 1,
      body: recordSecret(`Comment ${uuidv7()}`),
      contextRef: await commentContextRef(fixtureClient(), s.assignee.userId, commentId, {
        version: 1,
      }),
    };
    const edited = await as(s.assignee.token)
      .patch(`/comments/${commentId}`)
      .send({
        operationId: uuidv7(),
        expectedVersionNo: 1,
        body: recordSecret(`Comment ${uuidv7()}`),
        contextRef: await commentContextRef(fixtureClient(), s.assignee.userId, commentId),
      });
    expect(edited.status).toBe(200);
    return {
      cardId,
      editFromVersionOne: () =>
        as(s.assignee.token)
          .patch(`/comments/${commentId}`)
          .send(fromVersionOne)
          .then((response) => response),
      dispute: () =>
        as(s.reviewer.token)
          .post(`/cards/${cardId}/disputes`)
          .send({
            operationId: uuidv7(),
            targetChangeId: started.id,
            reason: recordSecret(`Reason ${uuidv7()}`),
            expectedOutcome: recordSecret(`Outcome ${uuidv7()}`),
          })
          .then((response) => response),
    };
  }

  it('a comment conflict waits for a manual dispute in flight and joins its case', async () => {
    const { cardId, editFromVersionOne, dispute } = await twoDoors();
    const barrier = useBarrier();
    const held = barrier.checkpoint('dispute before COMMIT', 'beforeCommit', {
      label: 'card.dispute',
    });
    const disputing = dispute();
    await held.reached;
    const holderPid = await idleInTransactionPid();
    const editing = editFromVersionOne();
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.blockingPids).toEqual([holderPid]);
    held.release();

    const disputed = expectRecorded(await disputing);
    const recorded = expectCommentRecorded(await editing);
    expect(recorded.caseId).toBe(disputed.caseId);
    expect(await casesOf(cardId)).toEqual([
      expect.objectContaining({ origin: 'MANUAL', status: 'OPEN', revision: 1 }),
    ]);
    expect(await objectionsOf(cardId)).toHaveLength(2);
  });

  it('a manual dispute waits for a comment conflict in flight and joins its case', async () => {
    const { cardId, editFromVersionOne, dispute } = await twoDoors();
    const barrier = useBarrier();
    // Only the second attempt commits: the first, under the board FOR SHARE, rolls back.
    const held = barrier.checkpoint('comment rerun before COMMIT', 'beforeCommit', {
      label: 'comment.edit',
    });
    const editing = editFromVersionOne();
    await held.reached;
    const holderPid = await idleInTransactionPid();
    const disputing = dispute();
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.blockingPids).toEqual([holderPid]);
    held.release();

    const recorded = expectCommentRecorded(await editing);
    const disputed = expectRecorded(await disputing);
    expect(disputed.caseId).toBe(recorded.caseId);
    expect(await casesOf(cardId)).toEqual([
      expect.objectContaining({ origin: 'AUTOMATIC_CONFLICT', status: 'OPEN', revision: 1 }),
    ]);
    expect(await objectionsOf(cardId)).toHaveLength(2);
  });
});

describe('a command that is invalid now is judged against the change that made it so', () => {
  it('targets the approval, not the earlier overlapping submission, of a cancellation', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await step(s.assignee, cardId, 'start');
    // The owner's view: In Progress. The card is then submitted, reviewed and approved.
    const sent = await bodyOf(s.owner, cardId, 1, cancelFields());
    await step(s.assignee, cardId, 'submit', submitFields());
    await step(s.reviewer, cardId, 'begin-review');
    await step(s.reviewer, cardId, 'approve');
    const approved = await lastChange(cardId);
    expect(approved.type).toBe('APPROVED');

    // Valid at its base and invalid now (a finished card): the conflict is with the approval,
    // the change that made it invalid, which stays disputable (System Design §4.8.2 step 4).
    const data = expectRecorded(await post(s.owner, cardId, 'cancel', sent));

    expect((await objectionsOf(cardId))[0]).toMatchObject({
      id: data.objectionId,
      target: approved.id,
    });
    expect((await changesOf(cardId)).at(-1)?.finality).toBe('UNDER_CASE');
  });

  it('targets the last revision request, not the first, of an approval based before two rounds', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await step(s.assignee, cardId, 'start');
    await step(s.assignee, cardId, 'submit', submitFields());
    await step(s.reviewer, cardId, 'begin-review');
    const sent = await bodyOf(s.reviewer, cardId, 3);
    for (let round = 0; round < 2; round += 1) {
      if (round > 0) {
        await step(s.assignee, cardId, 'submit', submitFields());
        await step(s.reviewer, cardId, 'begin-review');
      }
      await step(s.reviewer, cardId, 'request-revision', cancelFields());
    }
    const [first, second] = (await changesOf(cardId)).filter(
      (change) => change.type === 'REVISION_REQUESTED',
    );
    expect(first?.id).not.toBe(second?.id);

    // In review at its base, and in review again in between: only the second request made it
    // invalid for good, and the first one is not what it conflicts with.
    const data = expectRecorded(await post(s.reviewer, cardId, 'approve', sent));

    expect((await objectionsOf(cardId))[0]).toMatchObject({
      id: data.objectionId,
      target: second?.id,
    });
  });

  it('records an edit that lands on the value another edit just set', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const [card] = await testDb().prisma.$queryRaw<{ priority: string }[]>`
      SELECT priority::text AS priority FROM cards WHERE id = ${cardId}::uuid`;
    const other = card?.priority === 'HIGH' ? 'LOW' : 'HIGH';
    const sent = await bodyOf(s.otherOwner, cardId, 0, { priority: other });
    expect((await edit(s.owner, cardId, 0, { priority: other })).status).toBe(200);
    const target = await lastChange(cardId);

    // It would have changed the card at its base: it is a conflict, not a no-op of its own.
    const data = expectRecorded(await patch(s.otherOwner, cardId, sent).then((r) => r));
    expect((await objectionsOf(cardId))[0]).toMatchObject({
      id: data.objectionId,
      target: target.id,
    });
  });

  it('answers STALE_FINAL when the change that made it invalid can no longer be disputed', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await step(s.assignee, cardId, 'start');
    await step(s.assignee, cardId, 'submit', submitFields());
    const submitted = await lastChange(cardId);
    await setChangeWindow(fixtureClient(), submitted.id, {
      finality: 'FINAL',
      disputeClosesAt: new Date(Date.now() - 60_000),
      anchorVerified: true,
    });

    // The start does not settle it: the submission locked the fields, and it is final.
    const sent = await bodyOf(s.owner, cardId, 0, { title: recordSecret(`Late ${uuidv7()}`) });
    expectError(await patch(s.owner, cardId, sent), 'STALE_FINAL', 409);
    expect(await casesOf(cardId)).toEqual([]);
  });

  it('records an approval from a view before the review began: it overlaps the review start', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await step(s.assignee, cardId, 'start');
    await step(s.assignee, cardId, 'submit', submitFields());
    const view = await bodyOf(s.reviewer, cardId, 2);
    await step(s.reviewer, cardId, 'begin-review');
    const started = await lastChange(cardId);

    // Not allowed from the awaiting-review view, allowed on the card now: a step overlaps the
    // status another change wrote, so it is a conflict with that change, not a refusal.
    const data = expectRecorded(await post(s.reviewer, cardId, 'approve', view));

    expect((await objectionsOf(cardId))[0]).toMatchObject({
      id: data.objectionId,
      target: started.id,
    });
    expect((await cardRow(cardId)).status).toBe('IN_REVIEW');
  });
});

describe('a command refused on its own base is never a conflict', () => {
  it('refuses a submission from a to-do view after the card was started and submitted', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const sent = await bodyOf(s.assignee, cardId, 0, submitFields());
    await step(s.assignee, cardId, 'start');
    await step(s.assignee, cardId, 'submit', submitFields());

    // Allowed in between (in progress), refused at its base and now.
    expectError(await post(s.assignee, cardId, 'submit', sent), 'CARD_TRANSITION_NOT_ALLOWED', 409);
    expect(await casesOf(cardId)).toEqual([]);
  });

  it('refuses a title edit from a locked view after the card came back and was locked again', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await step(s.assignee, cardId, 'start');
    await step(s.assignee, cardId, 'submit', submitFields());
    const sent = await bodyOf(s.owner, cardId, 2, { title: recordSecret(`Late ${uuidv7()}`) });
    await step(s.reviewer, cardId, 'begin-review');
    await step(s.reviewer, cardId, 'request-revision', cancelFields());
    await step(s.assignee, cardId, 'submit', submitFields());

    expectError(await patch(s.owner, cardId, sent), 'CARD_FIELDS_LOCKED', 409);
    expect(await casesOf(cardId)).toEqual([]);
  });

  it('refuses an edit that changed nothing at its base and changes nothing now', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const [card] = await testDb().prisma.$queryRaw<{ priority: string }[]>`
      SELECT priority::text AS priority FROM cards WHERE id = ${cardId}::uuid`;
    const priority = card?.priority ?? 'NORMAL';
    const other = priority === 'HIGH' ? 'LOW' : 'HIGH';
    const sent = await bodyOf(s.otherOwner, cardId, 0, { priority });
    expect((await edit(s.owner, cardId, 0, { priority: other })).status).toBe(200);
    expect((await edit(s.owner, cardId, 1, { priority })).status).toBe(200);

    // At its base the card already had this priority, and it has it again now.
    expectError(await patch(s.otherOwner, cardId, sent), 'CARD_UNCHANGED', 409);
    expect(await casesOf(cardId)).toEqual([]);
  });
});

describe('a metadata edit refused on its base and now, for different reasons, is its own refusal', () => {
  const priorityOf = async (cardId: string) => {
    const [card] = await testDb().prisma.$queryRaw<{ priority: string }[]>`
      SELECT priority::text AS priority FROM cards WHERE id = ${cardId}::uuid`;
    return card?.priority ?? 'NORMAL';
  };

  it('answers CARD_FIELDS_LOCKED to an edit that changed nothing at its base, once the card is locked', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const sent = await bodyOf(s.owner, cardId, 0, { priority: await priorityOf(cardId) });
    await step(s.assignee, cardId, 'start');
    await step(s.assignee, cardId, 'submit', submitFields());

    // At its base it changed nothing; now the fields are locked: refused on both, no case.
    expectError(await patch(s.owner, cardId, sent), 'CARD_FIELDS_LOCKED', 409);
    expect(await casesOf(cardId)).toEqual([]);
    expect(await receiptOf(sent.operationId)).toMatchObject({ status: 'REJECTED' });
  });

  it('answers CARD_UNCHANGED to an edit from a locked view that lands on the value another edit set', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const other = (await priorityOf(cardId)) === 'HIGH' ? 'LOW' : 'HIGH';
    await step(s.assignee, cardId, 'start');
    await step(s.assignee, cardId, 'submit', submitFields());
    const sent = await bodyOf(s.owner, cardId, 2, { priority: other });
    await step(s.reviewer, cardId, 'begin-review');
    await step(s.reviewer, cardId, 'request-revision', cancelFields());
    const { version } = await cardRow(cardId);
    expect((await edit(s.owner, cardId, version, { priority: other })).status).toBe(200);

    // Locked at its base, and it changes nothing on the card now: refused on both, no case.
    expectError(await patch(s.owner, cardId, sent), 'CARD_UNCHANGED', 409);
    expect(await casesOf(cardId)).toEqual([]);
  });
});

describe('a metadata edit refused only at its base is not refused', () => {
  it('records an edit from a locked view that would change the card now and overlaps an edit', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const [card] = await testDb().prisma.$queryRaw<{ priority: string }[]>`
      SELECT priority::text AS priority FROM cards WHERE id = ${cardId}::uuid`;
    const [first, second] = card?.priority === 'HIGH' ? ['LOW', 'NORMAL'] : ['HIGH', 'LOW'];
    await step(s.assignee, cardId, 'start');
    await step(s.assignee, cardId, 'submit', submitFields());
    const sent = await bodyOf(s.owner, cardId, 2, { priority: second });
    await step(s.reviewer, cardId, 'begin-review');
    await step(s.reviewer, cardId, 'request-revision', cancelFields());
    const { version } = await cardRow(cardId);
    expect((await edit(s.owner, cardId, version, { priority: first })).status).toBe(200);
    const target = await lastChange(cardId);

    // Locked at its base, valid now (the card is open and the value differs): the current state
    // decides, so it is a conflict with the edit it overlaps, not a refusal.
    const data = expectRecorded(await patch(s.owner, cardId, sent));
    expect((await objectionsOf(cardId))[0]).toMatchObject({
      id: data.objectionId,
      target: target.id,
    });
  });
});

describe('step 5 judges the change that made a command invalid, not the earlier overlap', () => {
  const past = () => new Date(Date.now() - 60_000);

  /** A title edit based on the to-do card, after another title edit, a start and a submission. */
  async function lockedAfterOverlap(s: Setup) {
    const cardId = await newCard(s);
    const sent = await bodyOf(s.otherOwner, cardId, 0, { title: recordSecret(`Late ${uuidv7()}`) });
    expect(
      (await edit(s.owner, cardId, 0, { title: recordSecret(`First ${uuidv7()}`) })).status,
    ).toBe(200);
    const overlap = await lastChange(cardId);
    await step(s.assignee, cardId, 'start');
    await step(s.assignee, cardId, 'submit', submitFields());
    return { cardId, sent, overlap, cause: await lastChange(cardId) };
  }

  it('answers STALE_FINAL when the cause is final although the earlier overlap is still open', async () => {
    const s = await setup();
    const { cardId, sent, cause } = await lockedAfterOverlap(s);
    await setChangeWindow(fixtureClient(), cause.id, {
      finality: 'FINAL',
      disputeClosesAt: past(),
      anchorVerified: true,
    });
    expectError(await patch(s.otherOwner, cardId, sent), 'STALE_FINAL', 409);
    expect(await casesOf(cardId)).toEqual([]);
  });

  it('records against the cause when it is open although the earlier overlap is final', async () => {
    const s = await setup();
    const { cardId, sent, overlap, cause } = await lockedAfterOverlap(s);
    await setChangeWindow(fixtureClient(), overlap.id, {
      finality: 'FINAL',
      disputeClosesAt: past(),
      anchorVerified: true,
    });
    const data = expectRecorded(await patch(s.otherOwner, cardId, sent));
    expect((await objectionsOf(cardId))[0]).toMatchObject({
      id: data.objectionId,
      target: cause.id,
    });
  });

  it.each(['SUPERSEDED', 'RESOLVED'] as const)(
    'answers STALE_FINAL when the cause is %s',
    async (finality) => {
      const s = await setup();
      const { cardId, sent, cause } = await lockedAfterOverlap(s);
      await setChangeWindow(fixtureClient(), cause.id, {
        finality,
        disputeClosesAt: past(),
        anchorVerified: true,
      });
      expectError(await patch(s.otherOwner, cardId, sent), 'STALE_FINAL', 409);
    },
  );
});

describe('who is told', () => {
  it('leaves out an owner whose membership is deactivated', async () => {
    const s = await setup();
    await fixtureClient().query(
      `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now() WHERE id = $1`,
      [s.otherOwner.workspaceEpisodeId],
    );
    const { cardId } = await openedCase(s);
    expect(sorted(await toldOf(cardId))).toEqual([`CONFLICT_WARNING:${s.assignee.userId}`]);
  });

  it('shows a case event in the inbox with no change and no final-on date', async () => {
    const s = await setup();
    const { cardId } = await openedCase(s);
    for (const [actor, event] of [
      [s.assignee, 'CONFLICT_WARNING'],
      [s.otherOwner, 'CONFLICT_DETECTED'],
    ] as const) {
      const page = await as(actor.token).get('/notifications');
      const items = (
        page.body as { data: { eventType: string; card: { id: string }; cardChangeId: unknown }[] }
      ).data;
      const item = items.find((one) => one.eventType === event && one.card.id === cardId);
      expect(item).toMatchObject({ cardChangeId: null, disputeClosesAt: null });
    }
  });
});

describe('the reads show the open case', () => {
  it('shows it in the card detail and the board summary, and null for the other cards', async () => {
    const s = await setup();
    const { cardId, recorded } = await openedCase(s);
    const other = await newCard(s);
    const expected = { caseId: recorded.caseId, origin: 'AUTOMATIC_CONFLICT' };

    const detail = await as(s.owner.token).get(`/cards/${cardId}`);
    expect((detail.body as { data: { openCase: unknown } }).data.openCase).toEqual(expected);
    const otherDetail = await as(s.owner.token).get(`/cards/${other}`);
    expect((otherDetail.body as { data: { openCase: unknown } }).data.openCase).toBeNull();

    const summary = await as(s.owner.token).get(`/boards/${s.boardId}`);
    const cards = (
      summary.body as { data: { columns: { cards: { id: string; openCase: unknown }[] }[] } }
    ).data.columns.flatMap((column) => column.cards);
    expect(cards.find((card) => card.id === cardId)?.openCase).toEqual(expected);
    expect(cards.find((card) => card.id === other)?.openCase).toBeNull();
  });
});

it('keeps every text of the commands out of the logs', () => {
  expectNoSecretLogged();
});
