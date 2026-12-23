// A manual dispute (FR-36, System Design §4.4, §4.5), on real PostgreSQL: who may file it,
// which change it may challenge, what evidence it may cite, what is stored and who is told, and
// what a replay, a rollback and a card under a case do with it. The deadline at the card's gate
// (V-05) is in dispute-boundary.e2e-spec.ts.
import type { Response } from 'supertest';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { RealtimePublisher } from '../../src/modules/realtime/realtime-publisher';
import {
  account,
  api,
  appGet,
  as,
  expectError,
  expectFields,
  expectLimited,
  expectNoSecretLogged,
  expectRecorded,
  fixtureClient,
  logged,
  logMark,
  ownedWorkspace,
  rateLimiter,
  recordSecret,
  setupGovernanceApp,
  testDb,
  uniqueBoardName,
  useTransactionHooks,
  type WorkspaceActor,
  workspaceActorIn,
} from '../support/governance-app';
import {
  cardContextRef,
  insertAttachment,
  insertBoard,
  insertCardChange,
  insertCardDeletionRequest,
  insertComment,
  insertCommentChange,
  insertDisputeCase,
  insertDisputeDecision,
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
  readonly owner: WorkspaceActor;
  readonly otherOwner: WorkspaceActor;
  readonly assignee: WorkspaceActor;
  readonly reviewer: WorkspaceActor;
  /** The Organization Owner, who has no workspace episode. */
  readonly organizationOwner: Actor;
}

const makeEligible = (actor: WorkspaceActor) =>
  fixtureClient().query('UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1', [
    actor.workspaceEpisodeId,
  ]);

/** An active workspace with review required, two owners, an assignee, a reviewer and a board. */
async function setup(): Promise<Setup> {
  const { organizationId, workspaceId, owner, organizationOwner } = await ownedWorkspace();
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
    organizationOwner,
  };
}

async function newCard(s: Setup, assigneeUserId = s.assignee.userId): Promise<string> {
  const response = await as(s.owner.token)
    .post(`/boards/${s.boardId}/cards`)
    .send({
      operationId: uuidv7(),
      title: recordSecret(`Card ${uuidv7()}`),
      assigneeUserId,
      reviewerUserId: s.reviewer.userId,
    });
  expect(response.status).toBe(200);
  return (response.body as { data: { cardId: string } }).data.cardId;
}

interface Sent {
  readonly operationId: string;
  readonly body: Record<string, unknown>;
}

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

interface CardRow {
  readonly version: number;
}

async function cardRow(cardId: string): Promise<CardRow> {
  const [row] = await testDb().prisma.$queryRaw<CardRow[]>`
    SELECT version::integer AS version FROM cards WHERE id = ${cardId}::uuid`;
  if (row === undefined) throw new Error('No such card.');
  return row;
}

/** Applies a step by its holder at the card's current version and expects it to run. */
async function step(actor: Actor, cardId: string, route: string, fields = {}): Promise<void> {
  const { version } = await cardRow(cardId);
  const sent = await bodyOf(actor, cardId, version, fields);
  const response = await as(actor.token).post(`/cards/${cardId}/${route}`).send(sent.body);
  expect(response.status).toBe(200);
  expect((response.body as { code: string }).code).toBe('OK');
}

interface ChangeRow {
  readonly id: string;
  readonly type: string;
  readonly finality: string;
  readonly closesAt: Date | null;
}

async function changesOf(cardId: string): Promise<ChangeRow[]> {
  return testDb().prisma.$queryRaw<ChangeRow[]>`
    SELECT id, change_type::text AS type, finality::text AS finality,
           dispute_closes_at AS "closesAt"
      FROM card_changes WHERE card_id = ${cardId}::uuid ORDER BY sequence`;
}

const changeOf = async (cardId: string, type: string): Promise<ChangeRow> => {
  const change = (await changesOf(cardId)).find((one) => one.type === type);
  if (change === undefined) throw new Error(`The card has no ${type} change.`);
  return change;
};

/** A card the assignee has started: one change that can be challenged, at version 1. */
async function startedCard(s: Setup, assigneeUserId?: string, starter: Actor = s.assignee) {
  const cardId = await newCard(s, assigneeUserId);
  await step(starter, cardId, 'start');
  return { cardId, started: await changeOf(cardId, 'STARTED') };
}

const disputeBody = (targetChangeId: string, extra: Record<string, unknown> = {}) => ({
  operationId: uuidv7(),
  targetChangeId,
  reason: recordSecret(`Reason ${uuidv7()}`),
  expectedOutcome: recordSecret(`Outcome ${uuidv7()}`),
  ...extra,
});

const dispute = (actor: Actor, cardId: string, body: Record<string, unknown>): Promise<Response> =>
  as(actor.token).post(`/cards/${cardId}/disputes`).send(body);

const fieldOf = (response: Response): string | null =>
  (response.body as { errors: { field: string | null }[] }).errors[0]?.field ?? null;

const future = () => new Date(Date.now() + 3_600_000);
const past = () => new Date(Date.now() - 60_000);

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
  readonly reason: string | null;
  readonly expectedOutcome: string | null;
  readonly proposed: unknown;
  readonly contextRef: string | null;
  readonly registeredAt: Date;
}

async function objectionsOf(cardId: string): Promise<ObjectionRow[]> {
  return testDb().prisma.$queryRaw<ObjectionRow[]>`
    SELECT o.id, o.case_id AS "caseId", o.kind::text AS kind, o.target_change_id AS target,
           o.submitted_by_user_id AS by, o.status::text AS status, o.reason,
           o.expected_outcome AS "expectedOutcome", o.proposed_command AS proposed,
           o.observed_context_ref AS "contextRef", o.registered_at AS "registeredAt"
      FROM dispute_objections o JOIN dispute_cases d ON d.id = o.case_id
     WHERE d.card_id = ${cardId}::uuid ORDER BY o.created_at, o.id`;
}

async function evidenceOf(objectionId: string) {
  return testDb().prisma.$queryRaw<
    { commentVersionId: string | null; attachmentId: string | null; cardChangeId: string | null }[]
  >`
    SELECT comment_version_id AS "commentVersionId", attachment_id AS "attachmentId",
           card_change_id AS "cardChangeId"
      FROM dispute_evidence WHERE objection_id = ${objectionId}::uuid ORDER BY id`;
}

async function receiptOf(operationId: string): Promise<Record<string, unknown> | undefined> {
  const [row] = await testDb().prisma.$queryRaw<Record<string, unknown>[]>`
    SELECT status::text AS status, outcome_code AS "outcomeCode", result_ref AS "resultRef"
      FROM operation_receipts WHERE id = ${operationId}::uuid`;
  return row;
}

async function boardRevision(boardId: string): Promise<number> {
  const [row] = await testDb().prisma.$queryRaw<{ revision: number }[]>`
    SELECT board_revision::integer AS revision FROM boards WHERE id = ${boardId}::uuid`;
  return row?.revision ?? -1;
}

async function toldOf(cardId: string) {
  return testDb().prisma.$queryRaw<{ to: string; key: string }[]>`
    SELECT recipient_user_id AS "to", dedupe_key AS key FROM notifications
     WHERE card_id = ${cardId}::uuid AND event_type = 'MANUAL_DISPUTE_SUBMITTED'
     ORDER BY recipient_user_id`;
}

/** Cancels the started card from version 0, which conflicts with the start: an automatic case. */
async function automaticCase(s: Setup, cardId: string) {
  const sent = await bodyOf(s.owner, cardId, 0, { reason: recordSecret(`Why ${uuidv7()}`) });
  const response = await as(s.owner.token).post(`/cards/${cardId}/cancel`).send(sent.body);
  return expectRecorded(response);
}

/** A `RESOLUTION_APPLIED` change of the card and the decision it names, in one transaction. */
async function insertResolution(cardId: string, decidedByUserId: string): Promise<string> {
  const client = fixtureClient();
  const { caseId } = await insertDisputeCase(client, {
    cardId,
    status: 'CLOSED',
    closedAt: new Date(),
  });
  const decisionId = uuidv7();
  const changeId = uuidv7();
  await client.query('BEGIN');
  try {
    // The change and its decision name each other: the deferred keys allow it until COMMIT.
    await client.query(
      `INSERT INTO card_changes (id, card_id, sequence, change_type, actor_user_id, decision_id,
         base_card_version, resulting_card_version, persisted_at, dispute_closes_at, finality)
       VALUES ($1, $2, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM card_changes WHERE card_id = $2),
         'RESOLUTION_APPLIED', $3, $4, 0, 0, now(), NULL, 'NOT_APPLICABLE')`,
      [changeId, cardId, decidedByUserId, decisionId],
    );
    await insertDisputeDecision(client, { id: decisionId, caseId, decidedByUserId });
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
  return changeId;
}

// ---------------------------------------------------------------------------------------------

describe('who may file a manual dispute (FR-36, System Design §4.8.2)', () => {
  it.each(['assignee', 'reviewer'] as const)("the card's %s files it", async (who) => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    const answer = expectRecorded(await dispute(s[who], cardId, disputeBody(started.id)));
    expect(answer).toMatchObject({ cardId, version: 1 });
    expect(await objectionsOf(cardId)).toEqual([
      expect.objectContaining({ by: s[who].userId, kind: 'MANUAL_OBJECTION' }),
    ]);
  });

  it.each([
    ['a workspace member who is not assigned', (s: Setup) => workspaceMemberOf(s)],
    ['a Workspace Owner who is not assigned', (s: Setup) => Promise.resolve(s.owner)],
    ['an Organization Owner without a workspace episode', (s: Setup) => s.organizationOwner],
  ] as const)('refuses %s with FORBIDDEN and stores the refusal', async (_, who) => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    const body = disputeBody(started.id);
    expectError(await dispute(await who(s), cardId, body), 'FORBIDDEN', 403);
    expect(await receiptOf(body.operationId)).toMatchObject({
      status: 'REJECTED',
      outcomeCode: 'FORBIDDEN',
    });
    expect(await casesOf(cardId)).toEqual([]);
  });

  it('refuses the case handler when the handler is not assigned', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    const { caseId } = await automaticCase(s, cardId);
    await fixtureClient().query('UPDATE dispute_cases SET handler_user_id = $2 WHERE id = $1', [
      caseId,
      s.otherOwner.userId,
    ]);
    expectError(await dispute(s.otherOwner, cardId, disputeBody(started.id)), 'FORBIDDEN', 403);
    expect(await objectionsOf(cardId)).toHaveLength(1);
  });

  it('lets an owner who is also the assignee file it', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s, s.owner.userId, s.owner);
    expectRecorded(await dispute(s.owner, cardId, disputeBody(started.id)));
  });

  it('refuses an Organization Owner who is assigned but has no active workspace episode', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    await fixtureClient().query('UPDATE cards SET assignee_user_id = $2 WHERE id = $1', [
      cardId,
      s.organizationOwner.userId,
    ]);
    expectError(
      await dispute(s.organizationOwner, cardId, disputeBody(started.id)),
      'FORBIDDEN',
      403,
    );
  });

  it('answers 401 without a session, 403 EMAIL_NOT_VERIFIED and 400 for a malformed card ID', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    expectError(
      await api().post(`/cards/${cardId}/disputes`).send(disputeBody(started.id)),
      'UNAUTHENTICATED',
      401,
    );
    expectError(
      await dispute(await account(), cardId, disputeBody(started.id)),
      'EMAIL_NOT_VERIFIED',
      403,
    );
    expectFields(await dispute(s.assignee, 'not-an-id', disputeBody(started.id)), [
      'params.cardId',
    ]);
  });

  it.each([
    'none',
    'organization member',
    'deactivated organization member',
    'ended in workspace',
    'deactivated in workspace',
    'deactivated in organization',
    'other workspace owner',
  ] as const)(
    'answers a caller who is %s as the card read does, before authority, and stores nothing',
    async (state) => {
      const s = await setup();
      const { cardId, started } = await startedCard(s);
      const actor = await workspaceActorIn(s.workspaceId, s.organizationId, state);
      const read = await as(actor.token).get(`/cards/${cardId}`);
      expect([403, 404]).toContain(read.status);
      const body = disputeBody(started.id);
      const response = await dispute(actor, cardId, body);
      expect(response.status).toBe(read.status);
      expect((response.body as { code: string }).code).toBe((read.body as { code: string }).code);
      expect(await receiptOf(body.operationId)).toBeUndefined();
      expect(await casesOf(cardId)).toEqual([]);
    },
  );

  it('answers NOT_FOUND for an unknown card', async () => {
    const s = await setup();
    expectError(await dispute(s.assignee, uuidv7(), disputeBody(uuidv7())), 'NOT_FOUND', 404);
  });
});

async function workspaceMemberOf(s: Setup): Promise<WorkspaceActor> {
  return workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
}

describe('the board and the workspace must be active', () => {
  it('refuses a dispute on an archived board', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    await fixtureClient().query(
      `UPDATE boards SET status = 'ARCHIVED', archived_at = now(), archived_by_user_id = $2
        WHERE id = $1`,
      [s.boardId, s.owner.userId],
    );
    expectError(await dispute(s.assignee, cardId, disputeBody(started.id)), 'BOARD_ARCHIVED', 409);
    expect(await casesOf(cardId)).toEqual([]);
  });

  it('refuses a dispute in a workspace that is not active', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    await fixtureClient().query(
      `UPDATE workspaces SET status = 'PENDING_ACTIVATION', activated_at = NULL WHERE id = $1`,
      [s.workspaceId],
    );
    expectError(
      await dispute(s.assignee, cardId, disputeBody(started.id)),
      'WORKSPACE_NOT_ACTIVE',
      409,
    );
  });
});

describe('the challenged change (FR-36, AC-40)', () => {
  it('answers NOT_FOUND on the target for an unknown change', async () => {
    const s = await setup();
    const { cardId } = await startedCard(s);
    const response = await dispute(s.assignee, cardId, disputeBody(uuidv7()));
    expectError(response, 'NOT_FOUND', 404);
    expect(fieldOf(response)).toBe('body.targetChangeId');
  });

  it('answers NOT_FOUND for a change of another card', async () => {
    const s = await setup();
    const { cardId } = await startedCard(s);
    const foreign = await insertCardChange(fixtureClient(), {});
    expectError(await dispute(s.assignee, cardId, disputeBody(foreign)), 'NOT_FOUND', 404);
    expect(await casesOf(cardId)).toEqual([]);
  });

  it.each(['COMMENT_EDITED', 'COMMENT_DELETED'] as const)(
    'answers DISPUTE_TARGET_INVALID for a %s change',
    async (changeType) => {
      const s = await setup();
      const { cardId } = await startedCard(s);
      const { commentId, versionId } = await insertComment(fixtureClient(), {
        cardId,
        authorUserId: s.assignee.userId,
      });
      const changeId = await insertCommentChange(fixtureClient(), {
        cardId,
        commentId,
        commentVersionId: changeType === 'COMMENT_EDITED' ? versionId : null,
        changeType,
        actorUserId: s.assignee.userId,
      });
      const response = await dispute(s.assignee, cardId, disputeBody(changeId));
      expectError(response, 'DISPUTE_TARGET_INVALID', 409);
      expect(fieldOf(response)).toBe('body.targetChangeId');
      expect(await casesOf(cardId)).toEqual([]);
    },
  );

  it('answers DISPUTE_TARGET_INVALID for a resolution', async () => {
    const s = await setup();
    const { cardId } = await startedCard(s);
    const resolution = await insertResolution(cardId, s.owner.userId);
    expectError(
      await dispute(s.assignee, cardId, disputeBody(resolution)),
      'DISPUTE_TARGET_INVALID',
      409,
    );
  });

  it('may challenge any other type of change, a submission for one', async () => {
    const s = await setup();
    const { cardId } = await startedCard(s);
    await step(s.assignee, cardId, 'submit', { workSummary: recordSecret(`Done ${uuidv7()}`) });
    const submitted = await changeOf(cardId, 'SUBMITTED');
    expectRecorded(await dispute(s.reviewer, cardId, disputeBody(submitted.id)));
  });
});

describe('when two refusals apply, the earlier one in the order answers (authority, status, target, time, evidence)', () => {
  const archive = (s: Setup) =>
    fixtureClient().query(
      `UPDATE boards SET status = 'ARCHIVED', archived_at = now(), archived_by_user_id = $2
        WHERE id = $1`,
      [s.boardId, s.owner.userId],
    );
  const unknownEvidence = () => ({ evidence: [{ attachmentId: uuidv7() }] });
  const closed = { disputeClosesAt: past(), anchorVerified: true };

  it('refuses the caller before the board status', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    await archive(s);
    expectError(await dispute(s.owner, cardId, disputeBody(started.id)), 'FORBIDDEN', 403);
    expect(await casesOf(cardId)).toEqual([]);
  });

  it('refuses the workspace status before the board status', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    await archive(s);
    await fixtureClient().query(
      `UPDATE workspaces SET status = 'PENDING_ACTIVATION', activated_at = NULL WHERE id = $1`,
      [s.workspaceId],
    );
    expectError(
      await dispute(s.assignee, cardId, disputeBody(started.id)),
      'WORKSPACE_NOT_ACTIVE',
      409,
    );
  });

  it('refuses the board status before an unknown target', async () => {
    const s = await setup();
    const { cardId } = await startedCard(s);
    await archive(s);
    expectError(await dispute(s.assignee, cardId, disputeBody(uuidv7())), 'BOARD_ARCHIVED', 409);
  });

  it('refuses the board status before a late target and unusable evidence', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    await setChangeWindow(fixtureClient(), started.id, closed);
    await archive(s);
    expectError(
      await dispute(s.assignee, cardId, disputeBody(started.id, unknownEvidence())),
      'BOARD_ARCHIVED',
      409,
    );
  });

  it('refuses a change that cannot be disputed before its closed window', async () => {
    const s = await setup();
    const { cardId } = await startedCard(s);
    const { commentId } = await insertComment(fixtureClient(), {
      cardId,
      authorUserId: s.assignee.userId,
    });
    const changeId = await insertCommentChange(fixtureClient(), {
      cardId,
      commentId,
      commentVersionId: null,
      changeType: 'COMMENT_DELETED',
      actorUserId: s.assignee.userId,
    });
    await setChangeWindow(fixtureClient(), changeId, closed);
    expectError(
      await dispute(s.assignee, cardId, disputeBody(changeId)),
      'DISPUTE_TARGET_INVALID',
      409,
    );
  });

  it('refuses an unknown target before unusable evidence', async () => {
    const s = await setup();
    const { cardId } = await startedCard(s);
    expectError(
      await dispute(s.assignee, cardId, disputeBody(uuidv7(), unknownEvidence())),
      'NOT_FOUND',
      404,
    );
  });

  it('refuses a late target before unusable evidence', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    await setChangeWindow(fixtureClient(), started.id, closed);
    expectError(
      await dispute(s.assignee, cardId, disputeBody(started.id, unknownEvidence())),
      'STALE_FINAL',
      409,
    );
  });
});

describe('timeliness (System Design §4.4: before the close, or the anchor not verified yet)', () => {
  it.each([
    ['FINAL', { finality: 'FINAL' as const }],
    ['RESOLVED', { finality: 'RESOLVED' as const }],
    ['past its close with a verified anchor', { disputeClosesAt: past(), anchorVerified: true }],
  ])('answers STALE_FINAL for a change that is %s', async (_, window) => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    await setChangeWindow(fixtureClient(), started.id, window);
    const body = disputeBody(started.id);
    expectError(await dispute(s.assignee, cardId, body), 'STALE_FINAL', 409);
    expect(await casesOf(cardId)).toEqual([]);
    expect(await receiptOf(body.operationId)).toMatchObject({
      status: 'REJECTED',
      outcomeCode: 'STALE_FINAL',
    });
  });

  it('answers STALE_FINAL for a change that was superseded', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    await step(s.assignee, cardId, 'submit', { workSummary: recordSecret(`Done ${uuidv7()}`) });
    const submitted = await changeOf(cardId, 'SUBMITTED');
    await fixtureClient().query(
      `UPDATE card_changes SET finality = 'SUPERSEDED', superseded_by_change_id = $2 WHERE id = $1`,
      [started.id, submitted.id],
    );
    expectError(await dispute(s.assignee, cardId, disputeBody(started.id)), 'STALE_FINAL', 409);
  });

  it('records a dispute against a change whose time has passed but whose anchor is not verified', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    await setChangeWindow(fixtureClient(), started.id, {
      disputeClosesAt: past(),
      anchorVerified: false,
    });
    expectRecorded(await dispute(s.assignee, cardId, disputeBody(started.id)));
  });

  it('records a dispute against a change before its close, and against one already under a case', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    await setChangeWindow(fixtureClient(), started.id, {
      disputeClosesAt: future(),
      anchorVerified: true,
    });
    expectRecorded(await dispute(s.assignee, cardId, disputeBody(started.id)));
    expect((await changeOf(cardId, 'STARTED')).finality).toBe('UNDER_CASE');
    expectRecorded(await dispute(s.reviewer, cardId, disputeBody(started.id)));
    expect(await objectionsOf(cardId)).toHaveLength(2);
  });
});

describe('the texts and the evidence (FR-36, System Design §4.5)', () => {
  it.each([
    ['a blank reason', { reason: ' \n ' }, 'body.reason'],
    ['a blank expected outcome', { expectedOutcome: '  ' }, 'body.expectedOutcome'],
    ['a reason over 5,000 code points', { reason: 'x'.repeat(5_001) }, 'body.reason'],
    [
      'an expected outcome over 5,000 code points',
      { expectedOutcome: 'x'.repeat(5_001) },
      'body.expectedOutcome',
    ],
  ])('refuses %s with its field path', async (_, extra, field) => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    expectFields(await dispute(s.assignee, cardId, disputeBody(started.id, extra)), [field]);
    expect(await casesOf(cardId)).toEqual([]);
  });

  it('refuses more than 10 items, a repeated item and an item with two keys', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    const many = Array.from({ length: 11 }, () => ({ cardChangeId: uuidv7() }));
    expect(
      (await dispute(s.assignee, cardId, disputeBody(started.id, { evidence: many }))).status,
    ).toBe(400);
    const repeated = [{ cardChangeId: started.id }, { cardChangeId: started.id }];
    expect(
      (await dispute(s.assignee, cardId, disputeBody(started.id, { evidence: repeated }))).status,
    ).toBe(400);
    const both = [{ cardChangeId: started.id, attachmentId: uuidv7() }];
    expect(
      (await dispute(s.assignee, cardId, disputeBody(started.id, { evidence: both }))).status,
    ).toBe(400);
    expect(await casesOf(cardId)).toEqual([]);
  });

  it('stores the evidence of the card: a comment version, a file, a removed file and a change', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    const client = fixtureClient();
    const { versionId } = await insertComment(client, { cardId, authorUserId: s.assignee.userId });
    const { attachmentId } = await insertAttachment(client, { cardId });
    const { attachmentId: removedId } = await insertAttachment(client, {
      cardId,
      state: 'REMOVED',
      withRemoval: true,
    });
    const evidence = [
      { commentVersionId: versionId },
      { attachmentId },
      { attachmentId: removedId },
      { cardChangeId: started.id },
    ];
    const answer = expectRecorded(
      await dispute(s.assignee, cardId, disputeBody(started.id, { evidence })),
    );
    expect(await evidenceOf(answer.objectionId)).toEqual(
      expect.arrayContaining([
        { commentVersionId: versionId, attachmentId: null, cardChangeId: null },
        { commentVersionId: null, attachmentId, cardChangeId: null },
        { commentVersionId: null, attachmentId: removedId, cardChangeId: null },
        { commentVersionId: null, attachmentId: null, cardChangeId: started.id },
      ]),
    );
    expect(await evidenceOf(answer.objectionId)).toHaveLength(4);
  });

  it('accepts an evidence ID written in capitals as the same item', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    const { attachmentId } = await insertAttachment(fixtureClient(), { cardId });
    const answer = expectRecorded(
      await dispute(
        s.assignee,
        cardId,
        disputeBody(started.id, { evidence: [{ attachmentId: attachmentId.toUpperCase() }] }),
      ),
    );
    expect(await evidenceOf(answer.objectionId)).toEqual([
      { commentVersionId: null, attachmentId, cardChangeId: null },
    ]);
  });

  it('records a dispute with no evidence', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    const answer = expectRecorded(await dispute(s.assignee, cardId, disputeBody(started.id)));
    expect(await evidenceOf(answer.objectionId)).toEqual([]);
  });

  describe('refuses with EVIDENCE_INVALID, naming body.evidence, and records nothing', () => {
    const client = () => fixtureClient();
    it.each([
      [
        'a comment version of another card',
        async () => ({ commentVersionId: (await insertComment(client())).versionId }),
      ],
      [
        'a file of another card',
        async () => ({ attachmentId: (await insertAttachment(client())).attachmentId }),
      ],
      [
        'a change of another card',
        async () => ({ cardChangeId: await insertCardChange(client(), {}) }),
      ],
      ['an unknown comment version', () => Promise.resolve({ commentVersionId: uuidv7() })],
      ['an unknown file', () => Promise.resolve({ attachmentId: uuidv7() })],
      ['an unknown change', () => Promise.resolve({ cardChangeId: uuidv7() })],
    ])('%s', async (_, item) => {
      const s = await setup();
      const { cardId, started } = await startedCard(s);
      const response = await dispute(
        s.assignee,
        cardId,
        disputeBody(started.id, { evidence: [{ cardChangeId: started.id }, await item()] }),
      );
      expectError(response, 'EVIDENCE_INVALID', 400);
      expect(fieldOf(response)).toBe('body.evidence');
      expect(await casesOf(cardId)).toEqual([]);
      expect((await changeOf(cardId, 'STARTED')).finality).toBe('OPEN');
    });

    it('a purged file of the card', async () => {
      const s = await setup();
      const { cardId, started } = await startedCard(s);
      const { attachmentId } = await insertAttachment(client(), {
        cardId,
        state: 'PURGED',
        withRemoval: true,
        purgedAt: new Date(),
      });
      expectError(
        await dispute(
          s.assignee,
          cardId,
          disputeBody(started.id, { evidence: [{ attachmentId }] }),
        ),
        'EVIDENCE_INVALID',
        400,
      );
    });

    it('a file of the card named as a comment version', async () => {
      const s = await setup();
      const { cardId, started } = await startedCard(s);
      const { attachmentId } = await insertAttachment(client(), { cardId });
      expectError(
        await dispute(
          s.assignee,
          cardId,
          disputeBody(started.id, { evidence: [{ commentVersionId: attachmentId }] }),
        ),
        'EVIDENCE_INVALID',
        400,
      );
    });
  });
});

describe('what a manual dispute does (AC-23, AC-37)', () => {
  it('opens a MANUAL case, registers the objection with its reason and freezes the card', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    const revision = await boardRevision(s.boardId);
    const body = disputeBody(started.id, { reason: `  ${recordSecret(`R ${uuidv7()}`)}  ` });
    const answer = expectRecorded(await dispute(s.assignee, cardId, body));
    expect(answer).toEqual({
      cardId,
      version: 1,
      caseId: expect.any(String) as string,
      objectionId: expect.any(String) as string,
    });

    expect(await casesOf(cardId)).toEqual([
      { id: answer.caseId, origin: 'MANUAL', status: 'OPEN', revision: 0 },
    ]);
    const [objection] = await objectionsOf(cardId);
    expect(objection).toMatchObject({
      id: answer.objectionId,
      kind: 'MANUAL_OBJECTION',
      target: started.id,
      by: s.assignee.userId,
      status: 'ACCEPTED',
      reason: body.reason.trim(),
      expectedOutcome: body.expectedOutcome,
      proposed: null,
      contextRef: null,
    });
    expect((await changeOf(cardId, 'STARTED')).finality).toBe('UNDER_CASE');
    expect((await cardRow(cardId)).version).toBe(1);
    expect(await boardRevision(s.boardId)).toBe(revision + 1);
    expect(await receiptOf(body.operationId)).toMatchObject({
      status: 'DISPUTE_RECORDED',
      outcomeCode: 'DISPUTE_RECORDED',
      resultRef: { cardId, version: 1, caseId: answer.caseId, objectionId: answer.objectionId },
    });

    // The freeze (FR-31): an ordinary change is refused, for an owner too.
    const edit = await bodyOf(s.owner, cardId, 1, { title: recordSecret(`T ${uuidv7()}`) });
    expectError(
      await as(s.owner.token).patch(`/cards/${cardId}`).send(edit.body),
      'CARD_UNDER_CASE',
      409,
    );
  });

  it('is accepted while the card is under an automatic case, and joins it', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    await step(s.assignee, cardId, 'submit', { workSummary: recordSecret(`Done ${uuidv7()}`) });
    const submitted = await changeOf(cardId, 'SUBMITTED');
    const opened = await automaticCase(s, cardId);
    const revision = await boardRevision(s.boardId);
    const before = await changesOf(cardId);

    const answer = expectRecorded(await dispute(s.reviewer, cardId, disputeBody(submitted.id)));
    expect(answer.caseId).toBe(opened.caseId);
    expect(await casesOf(cardId)).toEqual([
      { id: opened.caseId, origin: 'AUTOMATIC_CONFLICT', status: 'OPEN', revision: 1 },
    ]);
    expect(await boardRevision(s.boardId)).toBe(revision);
    expect((await changeOf(cardId, 'SUBMITTED')).finality).toBe('UNDER_CASE');
    // No deadline moves: the dispute's own change and the earlier one keep theirs (AC-37).
    const after = await changesOf(cardId);
    expect(after.map((change) => change.closesAt)).toEqual(before.map((change) => change.closesAt));
    expect(started.closesAt).toEqual(before.find((change) => change.id === started.id)?.closesAt);
  });

  it('joins the open case of a second participant on another change, with its own deadline', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    await step(s.assignee, cardId, 'submit', { workSummary: recordSecret(`Done ${uuidv7()}`) });
    const submitted = await changeOf(cardId, 'SUBMITTED');
    const first = expectRecorded(await dispute(s.assignee, cardId, disputeBody(started.id)));
    const closesBefore = (await changesOf(cardId)).map((change) => change.closesAt);
    const second = expectRecorded(await dispute(s.reviewer, cardId, disputeBody(submitted.id)));

    expect(second.caseId).toBe(first.caseId);
    expect(await casesOf(cardId)).toEqual([
      expect.objectContaining({ id: first.caseId, origin: 'MANUAL', revision: 1 }),
    ]);
    expect((await objectionsOf(cardId)).map((o) => ({ by: o.by, target: o.target }))).toEqual([
      { by: s.assignee.userId, target: started.id },
      { by: s.reviewer.userId, target: submitted.id },
    ]);
    expect((await changesOf(cardId)).map((change) => change.closesAt)).toEqual(closesBefore);
  });

  // System Design §4.8.3 "Board revision": the outcome's finality is a summary field.
  describe('on the outcome of a DONE card', () => {
    async function approvedCard(s: Setup) {
      const { cardId, started } = await startedCard(s);
      await step(s.assignee, cardId, 'submit', { workSummary: recordSecret(`Done ${uuidv7()}`) });
      await step(s.reviewer, cardId, 'begin-review');
      await step(s.reviewer, cardId, 'approve');
      const [card] = await testDb().prisma.$queryRaw<{ outcome: string }[]>`
        SELECT outcome_change_id AS outcome FROM cards WHERE id = ${cardId}::uuid`;
      if (card === undefined) throw new Error('The card has no outcome.');
      return { cardId, started, outcome: card.outcome };
    }
    const finalityOf = async (changeId: string): Promise<string | undefined> => {
      const [row] = await testDb().prisma.$queryRaw<{ finality: string }[]>`
        SELECT finality::text AS finality FROM card_changes WHERE id = ${changeId}::uuid`;
      return row?.finality;
    };

    it('advances the board revision once when the dispute joins the open case', async () => {
      const s = await setup();
      const { cardId, started, outcome } = await approvedCard(s);
      const first = expectRecorded(await dispute(s.assignee, cardId, disputeBody(started.id)));
      const revision = await boardRevision(s.boardId);

      const joined = expectRecorded(await dispute(s.reviewer, cardId, disputeBody(outcome)));

      expect(joined.caseId).toBe(first.caseId);
      expect(await finalityOf(outcome)).toBe('UNDER_CASE');
      expect(await boardRevision(s.boardId)).toBe(revision + 1);
    });

    it('advances the board revision once when the dispute opens the case', async () => {
      const s = await setup();
      const { cardId, outcome } = await approvedCard(s);
      const revision = await boardRevision(s.boardId);

      expectRecorded(await dispute(s.assignee, cardId, disputeBody(outcome)));

      expect(await finalityOf(outcome)).toBe('UNDER_CASE');
      expect(await boardRevision(s.boardId)).toBe(revision + 1);
    });

    it('keeps the board revision when a second dispute targets an outcome already under the case', async () => {
      const s = await setup();
      const { cardId, outcome } = await approvedCard(s);
      const first = expectRecorded(await dispute(s.assignee, cardId, disputeBody(outcome)));
      const revision = await boardRevision(s.boardId);

      const joined = expectRecorded(await dispute(s.reviewer, cardId, disputeBody(outcome)));

      expect(joined.caseId).toBe(first.caseId);
      expect(await finalityOf(outcome)).toBe('UNDER_CASE');
      expect(await boardRevision(s.boardId)).toBe(revision);
    });
  });

  it('refuses a late objection on another change while the case is open', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    await step(s.assignee, cardId, 'submit', { workSummary: recordSecret(`Done ${uuidv7()}`) });
    const submitted = await changeOf(cardId, 'SUBMITTED');
    expectRecorded(await dispute(s.assignee, cardId, disputeBody(started.id)));
    await setChangeWindow(fixtureClient(), submitted.id, {
      disputeClosesAt: past(),
      anchorVerified: true,
    });
    expectError(await dispute(s.reviewer, cardId, disputeBody(submitted.id)), 'STALE_FINAL', 409);
    expect(await objectionsOf(cardId)).toHaveLength(1);
    expect(await casesOf(cardId)).toEqual([expect.objectContaining({ revision: 0 })]);
  });

  it('records a dispute against a pending deletion request', async () => {
    const s = await setup();
    const { cardId } = await startedCard(s);
    const { changeId } = await insertCardDeletionRequest(fixtureClient(), { cardId });
    await setChangeWindow(fixtureClient(), changeId, {
      disputeClosesAt: future(),
      anchorVerified: true,
    });
    expectRecorded(await dispute(s.assignee, cardId, disputeBody(changeId)));
  });

  it('lets the same person file a second dispute against the same change', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    expectRecorded(await dispute(s.assignee, cardId, disputeBody(started.id)));
    expectRecorded(await dispute(s.assignee, cardId, disputeBody(started.id)));
    expect(await objectionsOf(cardId)).toHaveLength(2);
  });
  it('counts against card.write: a full limiter answers 429 and stores nothing', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    // The assignee spent one request on starting the card.
    for (let count = 0; count < 599; count += 1) {
      rateLimiter().consume('card.write', s.assignee.userId, 600, 3600);
    }
    const body = disputeBody(started.id);
    expectLimited(await dispute(s.assignee, cardId, body), 3600);
    expect(await receiptOf(body.operationId)).toBeUndefined();
    expect(await casesOf(cardId)).toEqual([]);
  });
});

describe('who is told (FR-25)', () => {
  it('tells every active Workspace Owner but the submitter, with the objection as dedupe key', async () => {
    const s = await setup();
    const deactivated = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace owner');
    await fixtureClient().query(
      `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now() WHERE id = $1`,
      [deactivated.workspaceEpisodeId],
    );
    const { cardId, started } = await startedCard(s);
    const answer = expectRecorded(await dispute(s.assignee, cardId, disputeBody(started.id)));
    const told = await toldOf(cardId);
    expect(told.map(({ to }) => to).sort()).toEqual([s.owner.userId, s.otherOwner.userId].sort());
    expect(told.every(({ key }) => key === `MANUAL_DISPUTE_SUBMITTED:${answer.objectionId}`)).toBe(
      true,
    );
    // Not the card's reviewer, not the Organization Owner without a workspace episode.
    expect(told.map(({ to }) => to)).not.toContain(s.reviewer.userId);
    expect(told.map(({ to }) => to)).not.toContain(s.organizationOwner.userId);
  });

  it('never tells the submitter, an owner who is also the assignee', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s, s.owner.userId, s.owner);
    expectRecorded(await dispute(s.owner, cardId, disputeBody(started.id)));
    expect((await toldOf(cardId)).map(({ to }) => to)).toEqual([s.otherOwner.userId]);
  });

  it('tells the owners again for the objection of a second participant', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    expectRecorded(await dispute(s.assignee, cardId, disputeBody(started.id)));
    expectRecorded(await dispute(s.reviewer, cardId, disputeBody(started.id)));
    expect(await toldOf(cardId)).toHaveLength(4);
  });
});

describe('receipts, a rollback, signals and logs', () => {
  it('answers a duplicate with the stored answer and registers nothing more', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    const body = disputeBody(started.id);
    const first = expectRecorded(await dispute(s.assignee, cardId, body));
    const [objection] = await objectionsOf(cardId);
    expect(expectRecorded(await dispute(s.assignee, cardId, body))).toEqual(first);
    expect(await objectionsOf(cardId)).toEqual([objection]);
    expect(await toldOf(cardId)).toHaveLength(2);
  });

  it('refuses the same operation ID with another body', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    const body = disputeBody(started.id);
    expectRecorded(await dispute(s.assignee, cardId, body));
    const other = { ...body, reason: recordSecret(`Other ${uuidv7()}`) };
    expectError(await dispute(s.assignee, cardId, other), 'OPERATION_ID_REUSED', 409);
    expect(await objectionsOf(cardId)).toHaveLength(1);
  });

  it('answers a stored refusal again, from the receipt', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    const body = disputeBody(started.id);
    expectError(await dispute(s.owner, cardId, body), 'FORBIDDEN', 403);
    expectError(await dispute(s.owner, cardId, body), 'FORBIDDEN', 403);
  });

  it('leaves no case, objection, evidence, notification or receipt when the transaction fails', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    const revision = await boardRevision(s.boardId);
    const body = disputeBody(started.id, { evidence: [{ cardChangeId: started.id }] });
    useTransactionHooks({
      beforeCommit: (event) => {
        if (event.label === 'card.dispute') throw new Error('Fails on purpose.');
      },
    });
    const spy = jest.spyOn(appGet(RealtimePublisher), 'publish');
    expectError(await dispute(s.assignee, cardId, body), 'INTERNAL_ERROR', 500);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    expect(await casesOf(cardId)).toEqual([]);
    expect(await objectionsOf(cardId)).toEqual([]);
    expect(await toldOf(cardId)).toEqual([]);
    expect(await receiptOf(body.operationId)).toBeUndefined();
    expect((await changeOf(cardId, 'STARTED')).finality).toBe('OPEN');
    expect(await boardRevision(s.boardId)).toBe(revision);
  });

  it('signals the board, the card and the notified people once, after the commit', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    const spy = jest.spyOn(appGet(RealtimePublisher), 'publish');
    expectRecorded(await dispute(s.assignee, cardId, disputeBody(started.id)));
    const scopes = spy.mock.calls.flatMap(([signals]) => signals.map(({ scope }) => scope));
    expect([...new Set(scopes)].sort()).toEqual(['board', 'card', 'notifications']);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('logs IDs and codes only, and stores no text in the receipt', async () => {
    const s = await setup();
    const { cardId, started } = await startedCard(s);
    const mark = logMark();
    const body = disputeBody(started.id);
    expectRecorded(await dispute(s.assignee, cardId, body));
    expect(logged('card.command', mark)).toMatchObject([
      {
        command: 'card.dispute',
        status: 'DISPUTE_RECORDED',
        code: 'DISPUTE_RECORDED',
        cardId,
        operationId: body.operationId,
        userId: s.assignee.userId,
      },
    ]);
    const stored = await testDb().prisma.$queryRaw<{ found: number }[]>`
      SELECT count(*)::integer AS found FROM operation_receipts
       WHERE result_ref::text LIKE ${`%${body.reason}%`}`;
    expect(stored[0]?.found).toBe(0);
  });
});

it('keeps every text of the disputes out of the logs', () => {
  expectNoSecretLogged();
});
