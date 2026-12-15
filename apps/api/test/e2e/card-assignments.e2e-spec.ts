// Assignment holds, replacement and return through HTTP on real PostgreSQL (FR-12, FR-17, FR-20,
// FR-21, AC-10, AC-30, AC-48, V-02). A hold is derived from the memberships on every read and
// under every command's locks, never stored: an invalid assignee, or an invalid reviewer where
// review is required, holds every workflow transition and the metadata edit of an unfinished
// card, while cancellation and replacement stay allowed. `POST /cards/:cardId/replace-assignment`
// lets a Workspace Owner replace one held assignment, with a reason the server derives. Membership
// changes are made with fixtures, as the governance routes would leave them; cards are created
// and moved through the API.
import {
  type AssignmentRole,
  cardCommandResultSchema,
  cardDetailSchema,
  boardSummarySchema,
  type ErrorCode,
  successEnvelopeSchema,
} from '@workaholyx/contracts';
import type { Client } from 'pg';
import type { Response } from 'supertest';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { waitUntilBlocked } from '../support/barrier';
import { CARD_PATHS, type PathLock } from '../support/card-paths';
import { cardContextRef, insertBoard, insertWorkspaceMembership } from '../support/fixtures';
import {
  account,
  api,
  as,
  expectError,
  expectRecorded,
  expectLimited,
  expectNoSecretLogged,
  fixtureClient,
  INFO,
  lockWaiterPid,
  logged,
  logMark,
  openClient,
  ownedWorkspace,
  rateLimiter,
  recordSecret,
  setupGovernanceApp,
  testDb,
  uniqueBoardName,
  useTransactionHooks,
  verifierOf,
  WARN,
  WORKSPACE_ACTOR_STATES,
  type WorkspaceActor,
  type WorkspaceActorState,
  workspaceActorIn,
  workspaceIn,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

const resultEnvelope = successEnvelopeSchema(cardCommandResultSchema);
const detailEnvelope = successEnvelopeSchema(cardDetailSchema);
const summaryEnvelope = successEnvelopeSchema(boardSummarySchema);

type Status = 'TO_DO' | 'IN_PROGRESS' | 'AWAITING_REVIEW' | 'IN_REVIEW' | 'DONE' | 'CANCELLED';
type Step = 'start' | 'submit' | 'complete' | 'begin-review' | 'request-revision' | 'approve';

interface Setup {
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly boardId: string;
  /** An effective Workspace Owner, eligible to review, assigned to nothing unless a test says so. */
  readonly owner: WorkspaceActor;
  readonly assignee: WorkspaceActor;
  /** An eligible ordinary member. */
  readonly reviewer: WorkspaceActor;
  readonly review: boolean;
}

const makeEligible = (actor: WorkspaceActor) =>
  fixtureClient().query('UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1', [
    actor.workspaceEpisodeId,
  ]);

async function setup(review = true): Promise<Setup> {
  const { organizationId, workspaceId, owner } = await ownedWorkspace();
  await makeEligible(owner);
  if (!review) {
    await fixtureClient().query('UPDATE workspaces SET review_required = false WHERE id = $1', [
      workspaceId,
    ]);
  }
  const assignee = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  const reviewer = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  await makeEligible(reviewer);
  const boardId = await insertBoard(fixtureClient(), {
    workspaceId,
    createdByUserId: owner.userId,
    name: uniqueBoardName(),
  });
  return { organizationId, workspaceId, boardId, owner, assignee, reviewer, review };
}

/** Another effective ordinary member of the workspace, eligible to review when `eligible`. */
async function memberOf(s: Setup, eligible = true): Promise<WorkspaceActor> {
  const member = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
  if (eligible) await makeEligible(member);
  return member;
}

function expectResult(response: Response): { cardId: string; version: number } {
  expect(response.status).toBe(200);
  const parsed = resultEnvelope.parse(response.body);
  expect(parsed).toMatchObject({ errors: null, code: 'OK', status: 200 });
  return parsed.data;
}

async function newCard(
  s: Setup,
  assignment: { assigneeUserId?: string; reviewerUserId?: string } = {},
): Promise<string> {
  const response = await as(s.owner.token)
    .post(`/boards/${s.boardId}/cards`)
    .send({
      operationId: uuidv7(),
      title: recordSecret(`Card ${uuidv7()}`),
      assigneeUserId: assignment.assigneeUserId ?? s.assignee.userId,
      ...(s.review ? { reviewerUserId: assignment.reviewerUserId ?? s.reviewer.userId } : {}),
    });
  return expectResult(response).cardId;
}

const ASSIGNEE_STEPS: readonly Step[] = ['start', 'submit', 'complete'];

function textOf(step: Step): Record<string, string> {
  if (step === 'submit' || step === 'complete') {
    return { workSummary: recordSecret(`Summary ${uuidv7()}`) };
  }
  if (step === 'request-revision') return { reason: recordSecret(`Revision ${uuidv7()}`) };
  return {};
}

const stepBody = (step: Step, expectedVersion: number) => ({
  operationId: uuidv7(),
  expectedVersion,
  ...textOf(step),
});

const contextRefs = new Map<string, string>();

/**
 * `body` with the card token its sender would hold: the session's own user, at the version the
 * body is based on (the server refuses a token for another version). A client that repeats an
 * operation resends the same body, token included, so the token is made once per operation, user
 * and version.
 */
async function withContext(token: string, cardId: string, body: object): Promise<object> {
  const { rows } = await fixtureClient().query<{ id: string }>(
    'SELECT user_id AS id FROM sessions WHERE token_verifier = $1',
    [verifierOf(token)],
  );
  const actorId = rows[0]?.id ?? uuidv7();
  const { operationId, expectedVersion } = body as {
    operationId?: unknown;
    expectedVersion?: unknown;
  };
  const version =
    typeof expectedVersion === 'number' && Number.isInteger(expectedVersion) && expectedVersion >= 0
      ? expectedVersion
      : undefined;
  const key = `${String(operationId)}|${actorId}|${cardId}|${String(version)}`;
  const contextRef =
    contextRefs.get(key) ?? (await cardContextRef(fixtureClient(), actorId, cardId, { version }));
  contextRefs.set(key, contextRef);
  return { contextRef, ...body };
}

const send = async (token: string, cardId: string, step: Step, body: object) =>
  as(token)
    .post(`/cards/${cardId}/${step}`)
    .send(await withContext(token, cardId, body));

/** Takes FR-16 steps in order, each by the given holder of its assignment, at the current version. */
async function walk(
  cardId: string,
  steps: readonly Step[],
  by: { assignee: WorkspaceActor; reviewer: WorkspaceActor },
): Promise<void> {
  for (const step of steps) {
    const actor = ASSIGNEE_STEPS.includes(step) ? by.assignee : by.reviewer;
    const { version } = await cardRow(cardId);
    expectResult(await send(actor.token, cardId, step, stepBody(step, version)));
  }
}

interface ReplaceBody {
  readonly operationId: string;
  readonly expectedVersion: number;
  readonly role: AssignmentRole;
  readonly newUserId: string;
}

const replaceBody = (
  expectedVersion: number,
  role: AssignmentRole,
  newUserId: string,
): ReplaceBody => ({ operationId: uuidv7(), expectedVersion, role, newUserId });

const replace = async (token: string, cardId: string, body: object) =>
  as(token)
    .post(`/cards/${cardId}/replace-assignment`)
    .send(await withContext(token, cardId, body));

const edit = async (token: string, cardId: string, expectedVersion: number) =>
  as(token)
    .patch(`/cards/${cardId}`)
    .send(
      await withContext(token, cardId, {
        operationId: uuidv7(),
        expectedVersion,
        priority: 'HIGH',
      }),
    );

// ---------------------------------------------------------------------------------------------
// Membership changes, as the governance routes leave them.

type Cause =
  | 'removed'
  | 'left'
  | 'ended with the organization'
  | 'deactivated in the workspace'
  | 'deactivated in the organization';
type ReviewerCause = Cause | 'no longer an eligible reviewer';

const CAUSES: readonly Cause[] = [
  'removed',
  'left',
  'ended with the organization',
  'deactivated in the workspace',
  'deactivated in the organization',
];
const REVIEWER_CAUSES: readonly ReviewerCause[] = [...CAUSES, 'no longer an eligible reviewer'];

/** FR-20, ERD ReplacementReason: what each cause is recorded as. */
const REASON: Record<ReviewerCause, string> = {
  removed: 'MEMBER_REMOVED',
  left: 'MEMBER_LEFT',
  'ended with the organization': 'MEMBER_REMOVED',
  'deactivated in the workspace': 'MEMBER_DEACTIVATED',
  'deactivated in the organization': 'MEMBER_DEACTIVATED',
  'no longer an eligible reviewer': 'REVIEWER_ELIGIBILITY_REVOKED',
};

const endEpisode = (actor: WorkspaceActor, endReason: string) =>
  fixtureClient().query(
    `UPDATE workspace_memberships SET status = 'ENDED', end_reason = $2, ended_at = now()
      WHERE id = $1`,
    [actor.workspaceEpisodeId, endReason],
  );

async function invalidate(actor: WorkspaceActor, cause: ReviewerCause): Promise<void> {
  const update = (sql: string, id: string | null) => fixtureClient().query(sql, [id]);
  if (cause === 'removed') await endEpisode(actor, 'REMOVED');
  if (cause === 'left') await endEpisode(actor, 'LEFT');
  if (cause === 'ended with the organization') {
    await update(
      `UPDATE organization_memberships SET status = 'ENDED', end_reason = 'LEFT', ended_at = now()
        WHERE id = $1`,
      actor.episodeId,
    );
    await endEpisode(actor, 'ORGANIZATION_ENDED');
  }
  if (cause === 'deactivated in the workspace') {
    await update(
      `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now()
        WHERE id = $1`,
      actor.workspaceEpisodeId,
    );
  }
  if (cause === 'deactivated in the organization') {
    await update(
      `UPDATE organization_memberships SET status = 'DEACTIVATED', deactivated_at = now()
        WHERE id = $1`,
      actor.episodeId,
    );
  }
  if (cause === 'no longer an eligible reviewer') {
    await update(
      'UPDATE workspace_memberships SET reviewer_eligible = false WHERE id = $1',
      actor.workspaceEpisodeId,
    );
  }
}

/**
 * A new ACTIVE workspace episode of the same person, after an ended one (FR-21: re-entry). A new
 * episode starts without reviewer eligibility (ERD §2.2); `eligible` stands for an owner granting
 * it afterwards.
 */
const reenter = (
  s: Setup,
  actor: WorkspaceActor,
  role: 'OWNER' | 'MEMBER' = 'MEMBER',
  eligible = false,
): Promise<string> =>
  insertWorkspaceMembership(fixtureClient(), {
    workspaceId: s.workspaceId,
    organizationId: s.organizationId,
    userId: actor.userId,
    organizationMembershipId: actor.episodeId ?? undefined,
    role,
    reviewerEligible: eligible,
  });

/** The backend process of a raw connection, as pg_blocking_pids names it. */
function holderPid(client: Client): number {
  return (client as unknown as { processID: number }).processID;
}

/**
 * Runs `change` in a transaction that holds the organization row FOR UPDATE, as a governance
 * route does, sends `command` while it is open, proves from PostgreSQL that the command waits on
 * that transaction, then commits and returns the answer: the command reads the memberships the
 * change committed, not the ones before it.
 */
async function afterLockedChange(
  s: Setup,
  change: (holder: Client) => Promise<unknown>,
  command: () => PromiseLike<Response>,
): Promise<Response> {
  const holder = await openClient();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [s.organizationId]);
    await change(holder);
    // supertest sends a request only once it is awaited or then'd.
    const answer = command().then((r) => r);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.blockingPids).toEqual([holderPid(holder)]);
    await holder.query('COMMIT');
    return await answer;
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
  }
}

// ---------------------------------------------------------------------------------------------
// Reads of the stored state.

interface CardRow {
  readonly status: Status;
  readonly version: number;
  readonly assignee: string;
  readonly reviewer: string | null;
  readonly revisionRequested: boolean;
}

async function cardRow(cardId: string): Promise<CardRow> {
  const [row] = await testDb().prisma.$queryRaw<CardRow[]>`
    SELECT status::text AS status, version::integer AS version, assignee_user_id AS assignee,
           reviewer_user_id AS reviewer, revision_requested AS "revisionRequested"
      FROM cards WHERE id = ${cardId}::uuid`;
  if (row === undefined) throw new Error('No such card.');
  return row;
}

interface ChangeRow {
  readonly id: string;
  readonly type: string;
  readonly actor: string;
  readonly fromStatus: string | null;
  readonly toStatus: string | null;
  readonly base: number;
  readonly result: number;
  readonly window: number;
}

async function changesOf(cardId: string): Promise<ChangeRow[]> {
  return testDb().prisma.$queryRaw<ChangeRow[]>`
    SELECT id, change_type::text AS type, actor_user_id AS actor,
           from_status::text AS "fromStatus", to_status::text AS "toStatus",
           base_card_version::integer AS base, resulting_card_version::integer AS result,
           extract(epoch FROM dispute_closes_at - persisted_at)::integer AS window
      FROM card_changes WHERE card_id = ${cardId}::uuid ORDER BY sequence`;
}

interface AssignmentRow {
  readonly role: string;
  readonly previous: string | null;
  readonly next: string;
  readonly reason: string;
}

async function assignmentsOf(changeId: string): Promise<AssignmentRow[]> {
  return testDb().prisma.$queryRaw<AssignmentRow[]>`
    SELECT role::text AS role, previous_user_id AS previous, new_user_id AS next,
           reason::text AS reason
      FROM card_assignment_changes WHERE change_id = ${changeId}::uuid ORDER BY role`;
}

async function boardRevision(boardId: string): Promise<number> {
  const [board] = await testDb().prisma.$queryRaw<{ revision: number }[]>`
    SELECT board_revision::integer AS revision FROM boards WHERE id = ${boardId}::uuid`;
  return board?.revision ?? -1;
}

async function jobsOf(cardId: string): Promise<number> {
  const [row] = await testDb().prisma.$queryRaw<{ count: number }[]>`
    SELECT count(*)::integer AS count FROM jobs WHERE payload ->> 'cardId' = ${cardId}`;
  return row?.count ?? 0;
}

/** Everything a refused or unauthorized command must leave as it was. */
async function stateOf(s: Setup, cardId: string): Promise<unknown> {
  return {
    card: await cardRow(cardId),
    changes: await changesOf(cardId),
    revision: await boardRevision(s.boardId),
    jobs: await jobsOf(cardId),
  };
}

async function receiptOf(operationId: unknown): Promise<Record<string, unknown> | undefined> {
  const [row] = await testDb().prisma.$queryRaw<Record<string, unknown>[]>`
    SELECT status::text AS status, outcome_code AS "outcomeCode", result_ref AS "resultRef",
           command_type AS "commandType"
      FROM operation_receipts WHERE id = ${String(operationId)}::uuid`;
  return row;
}

/** `heldRoles` as the detail and the summary answer it to the owner; both must agree. */
async function heldRoles(s: Setup, cardId: string): Promise<AssignmentRole[]> {
  const detail = await as(s.owner.token).get(`/cards/${cardId}`);
  expect(detail.status).toBe(200);
  const fromDetail = detailEnvelope.parse(detail.body).data.heldRoles;
  const summary = await as(s.owner.token).get(`/boards/${s.boardId}`);
  expect(summary.status).toBe(200);
  const card = summaryEnvelope
    .parse(summary.body)
    .data.columns.flatMap((column) => column.cards)
    .find((item) => item.id === cardId);
  expect(card?.heldRoles).toEqual(fromDetail);
  return fromDetail;
}

async function expectRefused(
  response: Response,
  operationId: unknown,
  code: ErrorCode,
  field?: string,
): Promise<void> {
  expectError(response, code, 409);
  expect(await receiptOf(operationId)).toMatchObject({
    status: 'REJECTED',
    outcomeCode: code,
    resultRef: field === undefined ? null : { field },
  });
}

/** A replacement that conflicted with a change since its base: recorded as an objection (§4.8.2 step 4). */
async function expectConflictRecorded(response: Response, operationId: unknown): Promise<void> {
  expectRecorded(response);
  expect(await receiptOf(operationId)).toMatchObject({
    status: 'DISPUTE_RECORDED',
    outcomeCode: 'DISPUTE_RECORDED',
  });
}

// ---------------------------------------------------------------------------------------------

describe('the hold of an invalid assignment (FR-20, AC-10, AC-30)', () => {
  it.each(CAUSES)(
    'holds the card when the assignee is %s: the reviewer cannot begin the review',
    async (cause) => {
      const s = await setup();
      const cardId = await newCard(s);
      await walk(cardId, ['start', 'submit'], s);
      expect(await heldRoles(s, cardId)).toEqual([]);
      await invalidate(s.assignee, cause);
      expect(await heldRoles(s, cardId)).toEqual(['ASSIGNEE']);
      const before = await stateOf(s, cardId);
      const body = stepBody('begin-review', 2);
      await expectRefused(
        await send(s.reviewer.token, cardId, 'begin-review', body),
        body.operationId,
        'ASSIGNMENT_ON_HOLD',
      );
      expect(await stateOf(s, cardId)).toEqual(before);
    },
  );

  it.each(REVIEWER_CAUSES)(
    'holds the card when the reviewer is %s: the assignee cannot start',
    async (cause) => {
      const s = await setup();
      const cardId = await newCard(s);
      await invalidate(s.reviewer, cause);
      expect(await heldRoles(s, cardId)).toEqual(['REVIEWER']);
      const before = await stateOf(s, cardId);
      const body = stepBody('start', 0);
      await expectRefused(
        await send(s.assignee.token, cardId, 'start', body),
        body.operationId,
        'ASSIGNMENT_ON_HOLD',
      );
      expect(await stateOf(s, cardId)).toEqual(before);
    },
  );

  it('holds both assignments when both holders are gone', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await invalidate(s.assignee, 'left');
    await invalidate(s.reviewer, 'removed');
    expect(await heldRoles(s, cardId)).toEqual(['ASSIGNEE', 'REVIEWER']);
  });

  it('holds nothing in a workspace without review whose card has a valid assignee', async () => {
    const s = await setup(false);
    const cardId = await newCard(s);
    await invalidate(s.reviewer, 'removed');
    expect(await heldRoles(s, cardId)).toEqual([]);
    await invalidate(s.assignee, 'removed');
    expect(await heldRoles(s, cardId)).toEqual(['ASSIGNEE']);
  });

  // AC-30: revoked eligibility blocks that person's own review actions while they stay a member.
  it.each([
    ['begin-review', ['start', 'submit']],
    ['request-revision', ['start', 'submit', 'begin-review']],
    ['approve', ['start', 'submit', 'begin-review']],
  ] as const)(
    'refuses %s by a reviewer who lost eligibility, and stores it',
    async (step, path) => {
      const s = await setup();
      const cardId = await newCard(s);
      await walk(cardId, path, s);
      await invalidate(s.reviewer, 'no longer an eligible reviewer');
      const before = await stateOf(s, cardId);
      const body = stepBody(step, path.length);
      await expectRefused(
        await send(s.reviewer.token, cardId, step, body),
        body.operationId,
        'ASSIGNMENT_ON_HOLD',
      );
      expect(await stateOf(s, cardId)).toEqual(before);
    },
  );

  it.each([
    ['start', []],
    ['submit', ['start']],
  ] as const)('refuses %s by the assignee of a held card, and stores it', async (step, path) => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(cardId, path, s);
    await invalidate(s.reviewer, 'no longer an eligible reviewer');
    const before = await stateOf(s, cardId);
    const body = stepBody(step, path.length);
    await expectRefused(
      await send(s.assignee.token, cardId, step, body),
      body.operationId,
      'ASSIGNMENT_ON_HOLD',
    );
    expect(await stateOf(s, cardId)).toEqual(before);
  });

  it.each([
    ['approve', ['start', 'submit', 'begin-review']],
    ['request-revision', ['start', 'submit', 'begin-review']],
  ] as const)(
    'refuses %s by the reviewer while only the assignee is invalid, and stores it',
    async (step, path) => {
      const s = await setup();
      const cardId = await newCard(s);
      await walk(cardId, path, s);
      await invalidate(s.assignee, 'removed');
      expect(await heldRoles(s, cardId)).toEqual(['ASSIGNEE']);
      const before = await stateOf(s, cardId);
      const body = stepBody(step, path.length);
      await expectRefused(
        await send(s.reviewer.token, cardId, step, body),
        body.operationId,
        'ASSIGNMENT_ON_HOLD',
      );
      expect(await stateOf(s, cardId)).toEqual(before);
    },
  );

  it('refuses the metadata edit while only the assignee is invalid', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await invalidate(s.assignee, 'deactivated in the organization');
    const before = await stateOf(s, cardId);
    const body = { operationId: uuidv7(), expectedVersion: 0, priority: 'HIGH' };
    await expectRefused(
      await as(s.owner.token)
        .patch(`/cards/${cardId}`)
        .send(await withContext(s.owner.token, cardId, body)),
      body.operationId,
      'ASSIGNMENT_ON_HOLD',
    );
    expect(await stateOf(s, cardId)).toEqual(before);
  });

  // Without review only the assignee can hold the card, and only the assignee completes it: a
  // held completion is refused by the authority check first.
  it('refuses the completion of a card whose assignee left with FORBIDDEN', async () => {
    const s = await setup(false);
    const cardId = await newCard(s);
    await walk(cardId, ['start'], s);
    await invalidate(s.assignee, 'deactivated in the workspace');
    const body = stepBody('complete', 1);
    expectError(await send(s.assignee.token, cardId, 'complete', body), 'FORBIDDEN', 403);
  });

  it('holds both roles of a self-review person returned as MEMBER, not of a current OWNER (FR-12, FR-17)', async () => {
    const s = await setup();
    const person = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace owner');
    await makeEligible(person);
    const cardId = await newCard(s, {
      assigneeUserId: person.userId,
      reviewerUserId: person.userId,
    });
    expect(await heldRoles(s, cardId)).toEqual([]);
    await endEpisode(person, 'REMOVED');
    await reenter(s, person, 'MEMBER');
    expect(await heldRoles(s, cardId)).toEqual(['ASSIGNEE', 'REVIEWER']);
    const body = stepBody('start', 0);
    await expectRefused(
      await send(person.token, cardId, 'start', body),
      body.operationId,
      'ASSIGNMENT_ON_HOLD',
    );
  });

  it('lets an owner who holds both roles take every step of a reviewed card', async () => {
    const s = await setup();
    const cardId = await newCard(s, {
      assigneeUserId: s.owner.userId,
      reviewerUserId: s.owner.userId,
    });
    expect(await heldRoles(s, cardId)).toEqual([]);
    await walk(cardId, ['start', 'submit', 'begin-review', 'approve'], {
      assignee: s.owner,
      reviewer: s.owner,
    });
    expect((await cardRow(cardId)).status).toBe('DONE');
  });

  it('refuses the metadata edit of a held card, the owner assigned to it included', async () => {
    const s = await setup();
    const cardId = await newCard(s, { assigneeUserId: s.owner.userId });
    await invalidate(s.reviewer, 'left');
    const before = await stateOf(s, cardId);
    const body = { operationId: uuidv7(), expectedVersion: 0, title: recordSecret('New title') };
    await expectRefused(
      await as(s.owner.token)
        .patch(`/cards/${cardId}`)
        .send(await withContext(s.owner.token, cardId, body)),
      body.operationId,
      'ASSIGNMENT_ON_HOLD',
    );
    expect(await stateOf(s, cardId)).toEqual(before);
  });

  it('lets an owner cancel a held card (FR-32)', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(cardId, ['start'], s);
    await invalidate(s.assignee, 'removed');
    expectResult(
      await as(s.owner.token)
        .post(`/cards/${cardId}/cancel`)
        .send(
          await withContext(s.owner.token, cardId, {
            operationId: uuidv7(),
            expectedVersion: 1,
            reason: recordSecret('Reason'),
          }),
        ),
    );
    expect((await cardRow(cardId)).status).toBe('CANCELLED');
    // A finished card holds nothing (FR-21: it does not change when a member leaves).
    expect(await heldRoles(s, cardId)).toEqual([]);
  });

  it('checks the hold after the authority, the workspace and the board, before the version', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await invalidate(s.reviewer, 'removed');
    // The removed reviewer cannot read the card; a member who does not hold the step gets 403.
    expectError(
      await send(s.reviewer.token, cardId, 'start', stepBody('start', 0)),
      'NOT_FOUND',
      404,
    );
    const outsider = await memberOf(s);
    expectError(
      await send(outsider.token, cardId, 'start', stepBody('start', 0)),
      'FORBIDDEN',
      403,
    );
    expectError(await edit(outsider.token, cardId, 0), 'FORBIDDEN', 403);
    // A version the card never had is refused by the hold before the stale rule.
    const held = stepBody('start', 9);
    await expectRefused(
      await send(s.assignee.token, cardId, 'start', held),
      held.operationId,
      'ASSIGNMENT_ON_HOLD',
    );
    expectError(await edit(s.owner.token, cardId, 9), 'ASSIGNMENT_ON_HOLD', 409);
    // The archived board before the hold.
    await fixtureClient().query(
      `UPDATE boards SET status = 'ARCHIVED', archived_at = now(), archived_by_user_id = $2
        WHERE id = $1`,
      [s.boardId, s.owner.userId],
    );
    expectError(
      await send(s.assignee.token, cardId, 'start', stepBody('start', 0)),
      'BOARD_ARCHIVED',
      409,
    );
    expectError(await edit(s.owner.token, cardId, 0), 'BOARD_ARCHIVED', 409);
  });
});

describe('the hold read under the command locks (System Design §4.8.2)', () => {
  it('a start waits for a membership change in progress, then answers ASSIGNMENT_ON_HOLD', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const body = stepBody('start', 0);
    const response = await afterLockedChange(
      s,
      (holder) =>
        holder.query(
          `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now()
            WHERE id = $1`,
          [s.reviewer.workspaceEpisodeId],
        ),
      () => send(s.assignee.token, cardId, 'start', body),
    );
    await expectRefused(response, body.operationId, 'ASSIGNMENT_ON_HOLD');
    expect((await cardRow(cardId)).status).toBe('TO_DO');
  });

  it('an edit waits for a membership change in progress, then answers ASSIGNMENT_ON_HOLD', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const body = { operationId: uuidv7(), expectedVersion: 0, priority: 'HIGH' };
    const response = await afterLockedChange(
      s,
      (holder) =>
        holder.query('UPDATE workspace_memberships SET reviewer_eligible = false WHERE id = $1', [
          s.reviewer.workspaceEpisodeId,
        ]),
      async () =>
        as(s.owner.token)
          .patch(`/cards/${cardId}`)
          .send(await withContext(s.owner.token, cardId, body)),
    );
    await expectRefused(response, body.operationId, 'ASSIGNMENT_ON_HOLD');
    expect((await cardRow(cardId)).version).toBe(0);
  });

  it('a replacement waits for a reactivation in progress, then answers REPLACEMENT_NOT_ALLOWED', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await invalidate(s.assignee, 'deactivated in the workspace');
    const body = replaceBody(0, 'ASSIGNEE', (await memberOf(s)).userId);
    const response = await afterLockedChange(
      s,
      (holder) =>
        holder.query(
          `UPDATE workspace_memberships SET status = 'ACTIVE', deactivated_at = NULL WHERE id = $1`,
          [s.assignee.workspaceEpisodeId],
        ),
      () => replace(s.owner.token, cardId, body),
    );
    await expectRefused(response, body.operationId, 'REPLACEMENT_NOT_ALLOWED');
    expect((await cardRow(cardId)).assignee).toBe(s.assignee.userId);
  });
});

describe('return of an unreplaced member (FR-21, AC-10)', () => {
  it('resumes a reactivated assignee with no command', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await invalidate(s.assignee, 'deactivated in the workspace');
    expect(await heldRoles(s, cardId)).toEqual(['ASSIGNEE']);
    await fixtureClient().query(
      `UPDATE workspace_memberships SET status = 'ACTIVE', deactivated_at = NULL WHERE id = $1`,
      [s.assignee.workspaceEpisodeId],
    );
    expect(await heldRoles(s, cardId)).toEqual([]);
    expectResult(await send(s.assignee.token, cardId, 'start', stepBody('start', 0)));
  });

  it('resumes a removed reviewer who joins again and is made eligible, from the status and the notes they left', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(cardId, ['start', 'submit', 'begin-review'], s);
    const before = await changesOf(cardId);
    await invalidate(s.reviewer, 'removed');
    expect(await heldRoles(s, cardId)).toEqual(['REVIEWER']);
    // Joining again does not give eligibility back: the card stays held until an owner does.
    await reenter(s, s.reviewer);
    expect(await heldRoles(s, cardId)).toEqual(['REVIEWER']);
    const held = stepBody('approve', 3);
    await expectRefused(
      await send(s.reviewer.token, cardId, 'approve', held),
      held.operationId,
      'ASSIGNMENT_ON_HOLD',
    );
    await fixtureClient().query(
      `UPDATE workspace_memberships SET reviewer_eligible = true
        WHERE workspace_id = $1 AND user_id = $2 AND status = 'ACTIVE'`,
      [s.workspaceId, s.reviewer.userId],
    );
    expect(await heldRoles(s, cardId)).toEqual([]);
    expect(await changesOf(cardId)).toEqual(before);
    expectResult(await send(s.reviewer.token, cardId, 'approve', stepBody('approve', 3)));
  });

  it('resumes a reviewer whose eligibility is given back', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await invalidate(s.reviewer, 'no longer an eligible reviewer');
    expect(await heldRoles(s, cardId)).toEqual(['REVIEWER']);
    await makeEligible(s.reviewer);
    expectResult(await send(s.assignee.token, cardId, 'start', stepBody('start', 0)));
  });

  it('gives a replaced member who returns no authority on the card', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await invalidate(s.assignee, 'removed');
    const successor = await memberOf(s);
    expectResult(
      await replace(s.owner.token, cardId, replaceBody(0, 'ASSIGNEE', successor.userId)),
    );
    await reenter(s, s.assignee);
    expect(await heldRoles(s, cardId)).toEqual([]);
    expectError(
      await send(s.assignee.token, cardId, 'start', stepBody('start', 1)),
      'FORBIDDEN',
      403,
    );
    expectResult(await send(successor.token, cardId, 'start', stepBody('start', 1)));
    expect((await cardRow(cardId)).assignee).toBe(successor.userId);
  });
});

describe('replacement of a held assignment (FR-20)', () => {
  const ROLE_CASES = [
    ...CAUSES.map((cause) => ['ASSIGNEE', cause] as const),
    ...REVIEWER_CAUSES.map((cause) => ['REVIEWER', cause] as const),
  ];

  it.each(ROLE_CASES)(
    'replaces the %s who is %s with another member and the derived reason',
    async (role, cause) => {
      const s = await setup();
      const cardId = await newCard(s);
      await walk(cardId, ['start'], s);
      const previous = role === 'ASSIGNEE' ? s.assignee : s.reviewer;
      await invalidate(previous, cause);
      const successor = await memberOf(s);
      const [revision, jobs, earlier] = [
        await boardRevision(s.boardId),
        await jobsOf(cardId),
        await changesOf(cardId),
      ];
      const body = replaceBody(1, role, successor.userId);
      expect(expectResult(await replace(s.owner.token, cardId, body))).toEqual({
        cardId,
        version: 2,
      });
      const card = await cardRow(cardId);
      expect(card).toEqual({
        status: 'IN_PROGRESS',
        version: 2,
        assignee: role === 'ASSIGNEE' ? successor.userId : s.assignee.userId,
        reviewer: role === 'REVIEWER' ? successor.userId : s.reviewer.userId,
        revisionRequested: false,
      });
      const changes = await changesOf(cardId);
      expect(changes.slice(0, -1)).toEqual(earlier);
      const last = changes.at(-1);
      expect(last).toMatchObject({
        type: 'ASSIGNMENT_REPLACED',
        actor: s.owner.userId,
        fromStatus: null,
        toStatus: null,
        base: 1,
        result: 2,
        window: 168 * 3600 + 60,
      });
      expect(await assignmentsOf(String(last?.id))).toEqual([
        { role, previous: previous.userId, next: successor.userId, reason: REASON[cause] },
      ]);
      expect(await boardRevision(s.boardId)).toBe(revision + 1);
      expect(await jobsOf(cardId)).toBe(jobs + 1);
      expect(await heldRoles(s, cardId)).toEqual([]);
      expect(await receiptOf(body.operationId)).toMatchObject({
        status: 'APPLIED',
        commandType: 'card.replace-assignment',
        resultRef: { cardId, version: 2 },
      });
    },
  );

  it('lets the owner take over the assignee, then work the card', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await invalidate(s.assignee, 'left');
    expectResult(await replace(s.owner.token, cardId, replaceBody(0, 'ASSIGNEE', s.owner.userId)));
    expect((await cardRow(cardId)).assignee).toBe(s.owner.userId);
    expectResult(await send(s.owner.token, cardId, 'start', stepBody('start', 1)));
  });

  it('lets an eligible owner take over the reviewer, then review', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(cardId, ['start', 'submit'], s);
    await invalidate(s.reviewer, 'deactivated in the organization');
    expectResult(await replace(s.owner.token, cardId, replaceBody(2, 'REVIEWER', s.owner.userId)));
    expectResult(await send(s.owner.token, cardId, 'begin-review', stepBody('begin-review', 3)));
  });

  it('lets an owner become both assignee and reviewer by replacement', async () => {
    const s = await setup();
    const cardId = await newCard(s, { reviewerUserId: s.owner.userId });
    await invalidate(s.assignee, 'removed');
    expectResult(await replace(s.owner.token, cardId, replaceBody(0, 'ASSIGNEE', s.owner.userId)));
    expect(await heldRoles(s, cardId)).toEqual([]);
  });

  // System Design §4.8.1: the anchor is the last statement before COMMIT. PostgreSQL records, in
  // each row version, the transaction (xmin) and the statement (cmin) that wrote it.
  it('anchors the replacement change in the last statement of the transaction', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await invalidate(s.assignee, 'left');
    const successor = await memberOf(s);
    const body = replaceBody(0, 'ASSIGNEE', successor.userId);
    expectResult(await replace(s.owner.token, cardId, body));
    const rows = await testDb().prisma.$queryRaw<{ name: string; tx: string; statement: number }[]>`
      SELECT 'change' AS name, xmin::text AS tx, cmin::text::int AS statement
        FROM card_changes WHERE card_id = ${cardId}::uuid AND change_type = 'ASSIGNMENT_REPLACED'
      UNION ALL SELECT 'receipt', xmin::text, cmin::text::int
        FROM operation_receipts WHERE id = ${body.operationId}::uuid
      UNION ALL SELECT 'card', xmin::text, cmin::text::int FROM cards WHERE id = ${cardId}::uuid
      UNION ALL SELECT 'job', j.xmin::text, j.cmin::text::int
        FROM jobs j JOIN card_changes ch ON ch.id::text = j.payload ->> 'changeId'
       WHERE ch.card_id = ${cardId}::uuid AND ch.change_type = 'ASSIGNMENT_REPLACED'
      UNION ALL SELECT 'assignment', a.xmin::text, a.cmin::text::int
        FROM card_assignment_changes a JOIN card_changes ch ON ch.id = a.change_id
       WHERE ch.card_id = ${cardId}::uuid AND ch.change_type = 'ASSIGNMENT_REPLACED'
      UNION ALL SELECT 'board', xmin::text, cmin::text::int FROM boards WHERE id = ${s.boardId}::uuid`;
    expect(rows.map((row) => row.name).sort()).toEqual(
      ['assignment', 'board', 'card', 'change', 'job', 'receipt'].sort(),
    );
    expect(new Set(rows.map((row) => row.tx)).size).toBe(1);
    const anchor = rows.find((row) => row.name === 'change')?.statement ?? -1;
    for (const row of rows.filter((other) => other.name !== 'change')) {
      // The card takes the anchored time in the anchor statement itself.
      const limit = row.name === 'card' ? anchor : anchor - 1;
      expect({ name: row.name, before: row.statement <= limit }).toEqual({
        name: row.name,
        before: true,
      });
    }
  });

  it('replaces one held role of two and leaves the other on hold', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await invalidate(s.assignee, 'left');
    await invalidate(s.reviewer, 'left');
    const successor = await memberOf(s);
    expectResult(
      await replace(s.owner.token, cardId, replaceBody(0, 'ASSIGNEE', successor.userId)),
    );
    expect(await heldRoles(s, cardId)).toEqual(['REVIEWER']);
  });

  it('replaces both roles of a self-review person returned as MEMBER with the reason of the ended episode', async () => {
    const s = await setup();
    const person = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace owner');
    await makeEligible(person);
    const cardId = await newCard(s, {
      assigneeUserId: person.userId,
      reviewerUserId: person.userId,
    });
    await endEpisode(person, 'LEFT');
    await reenter(s, person, 'MEMBER', true);
    // The person may keep one of the two roles once the other is someone else's.
    expectResult(
      await replace(s.owner.token, cardId, replaceBody(0, 'REVIEWER', s.reviewer.userId)),
    );
    expect(await heldRoles(s, cardId)).toEqual([]);
    const last = (await changesOf(cardId)).at(-1);
    expect(await assignmentsOf(String(last?.id))).toEqual([
      { role: 'REVIEWER', previous: person.userId, next: s.reviewer.userId, reason: 'MEMBER_LEFT' },
    ]);
  });

  describe('the derived reason (FR-20, ERD ReplacementReason)', () => {
    const replacedReason = async (s: Setup, cardId: string, role: AssignmentRole) => {
      const version = (await cardRow(cardId)).version;
      expectResult(
        await replace(
          s.owner.token,
          cardId,
          replaceBody(version, role, (await memberOf(s)).userId),
        ),
      );
      const last = (await changesOf(cardId)).at(-1);
      return (await assignmentsOf(String(last?.id)))[0]?.reason;
    };

    it('is the end reason of the latest ended episode in the workspace', async () => {
      const s = await setup();
      const cardId = await newCard(s);
      await endEpisode(s.assignee, 'LEFT');
      const second = await reenter(s, s.assignee);
      await fixtureClient().query(
        `UPDATE workspace_memberships SET status = 'ENDED', end_reason = 'REMOVED',
                ended_at = now() + interval '1 minute'
          WHERE id = $1`,
        [second],
      );
      expect(await replacedReason(s, cardId, 'ASSIGNEE')).toBe('MEMBER_REMOVED');
    });

    it('ignores an episode of the same person in another workspace that ended later', async () => {
      const s = await setup();
      const cardId = await newCard(s);
      await endEpisode(s.assignee, 'REMOVED');
      const elsewhere = await workspaceIn(s.organizationId, s.owner.userId);
      await insertWorkspaceMembership(fixtureClient(), {
        workspaceId: elsewhere,
        organizationId: s.organizationId,
        userId: s.assignee.userId,
        organizationMembershipId: s.assignee.episodeId ?? undefined,
        status: 'ENDED',
        endReason: 'LEFT',
        endedAt: new Date(Date.now() + 60_000),
      });
      expect(await replacedReason(s, cardId, 'ASSIGNEE')).toBe('MEMBER_REMOVED');
    });

    it('is the revoked eligibility of a reviewer who joined again without it, before the ended episode', async () => {
      const s = await setup();
      const cardId = await newCard(s);
      await endEpisode(s.reviewer, 'REMOVED');
      await reenter(s, s.reviewer);
      expect(await heldRoles(s, cardId)).toEqual(['REVIEWER']);
      expect(await replacedReason(s, cardId, 'REVIEWER')).toBe('REVIEWER_ELIGIBILITY_REVOKED');
    });
  });

  it('refuses to replace a valid assignment with REPLACEMENT_NOT_ALLOWED, and stores it', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const successor = await memberOf(s);
    const before = await stateOf(s, cardId);
    for (const role of ['ASSIGNEE', 'REVIEWER'] as const) {
      const body = replaceBody(0, role, successor.userId);
      await expectRefused(
        await replace(s.owner.token, cardId, body),
        body.operationId,
        'REPLACEMENT_NOT_ALLOWED',
      );
    }
    // The valid role of a card whose other role is held: only the affected assignment changes.
    await invalidate(s.reviewer, 'left');
    const body = replaceBody(0, 'ASSIGNEE', successor.userId);
    await expectRefused(
      await replace(s.owner.token, cardId, body),
      body.operationId,
      'REPLACEMENT_NOT_ALLOWED',
    );
    expect(await stateOf(s, cardId)).toEqual(before);
  });

  it('refuses the reviewer of a card without review with REPLACEMENT_NOT_ALLOWED', async () => {
    const s = await setup(false);
    const cardId = await newCard(s);
    await invalidate(s.assignee, 'left');
    const body = replaceBody(0, 'REVIEWER', s.owner.userId);
    await expectRefused(
      await replace(s.owner.token, cardId, body),
      body.operationId,
      'REPLACEMENT_NOT_ALLOWED',
    );
  });

  it('refuses a finished card: it holds nothing (FR-21)', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(cardId, ['start', 'submit', 'begin-review', 'approve'], s);
    await invalidate(s.assignee, 'removed');
    expect(await heldRoles(s, cardId)).toEqual([]);
    const body = replaceBody(4, 'ASSIGNEE', s.owner.userId);
    await expectRefused(
      await replace(s.owner.token, cardId, body),
      body.operationId,
      'REPLACEMENT_NOT_ALLOWED',
    );
  });

  it('records a replacement based before a held card was cancelled', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await invalidate(s.assignee, 'removed');
    expectResult(
      await as(s.owner.token)
        .post(`/cards/${cardId}/cancel`)
        .send(
          await withContext(s.owner.token, cardId, {
            operationId: uuidv7(),
            expectedVersion: 0,
            reason: recordSecret('Reason'),
          }),
        ),
    );
    // Judged on the current card first: the recorded conflict below freezes it.
    const current = replaceBody(1, 'ASSIGNEE', s.owner.userId);
    await expectRefused(
      await replace(s.owner.token, cardId, current),
      current.operationId,
      'REPLACEMENT_NOT_ALLOWED',
    );
    const stale = replaceBody(0, 'ASSIGNEE', s.owner.userId);
    await expectConflictRecorded(await replace(s.owner.token, cardId, stale), stale.operationId);
  });

  describe('a new user who breaks the creation rules (FR-14, FR-17)', () => {
    const CASES: [string, AssignmentRole, (s: Setup) => Promise<string>][] = [
      [
        'an organization member outside the workspace as assignee',
        'ASSIGNEE',
        async (s) =>
          (await workspaceActorIn(s.workspaceId, s.organizationId, 'organization member')).userId,
      ],
      [
        'a deactivated member as assignee',
        'ASSIGNEE',
        async (s) =>
          (await workspaceActorIn(s.workspaceId, s.organizationId, 'deactivated in workspace'))
            .userId,
      ],
      ['the person who left, as assignee', 'ASSIGNEE', (s) => Promise.resolve(s.assignee.userId)],
      [
        'a member who is not an eligible reviewer',
        'REVIEWER',
        async (s) => (await memberOf(s, false)).userId,
      ],
      [
        'the assignee, an ordinary member, as reviewer',
        'REVIEWER',
        (s) => Promise.resolve(s.assignee.userId),
      ],
      [
        'an Organization Owner without a workspace episode as reviewer',
        'REVIEWER',
        async (s) =>
          (await workspaceActorIn(s.workspaceId, s.organizationId, 'organization owner')).userId,
      ],
    ];

    it.each(CASES)(
      'refuses %s with ASSIGNMENT_INVALID on body.newUserId',
      async (_name, role, newUser) => {
        const s = await setup();
        const cardId = await newCard(s);
        await invalidate(role === 'ASSIGNEE' ? s.assignee : s.reviewer, 'left');
        const before = await stateOf(s, cardId);
        const body = replaceBody(0, role, await newUser(s));
        const response = await replace(s.owner.token, cardId, body);
        expect((response.body as { errors: unknown }).errors).toEqual([
          expect.objectContaining({ code: 'ASSIGNMENT_INVALID', field: 'body.newUserId' }),
        ]);
        await expectRefused(response, body.operationId, 'ASSIGNMENT_INVALID', 'body.newUserId');
        expect(await stateOf(s, cardId)).toEqual(before);
        // The duplicate answers the same field.
        const again = await replace(s.owner.token, cardId, body);
        expect((again.body as { errors: unknown }).errors).toEqual(
          (response.body as { errors: unknown }).errors,
        );
      },
    );
  });
});

describe('V-02: replacement during review (FR-20, AC-48)', () => {
  it('keeps In Review and the earlier notes, and gives the next decision to the new reviewer only', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(
      cardId,
      ['start', 'submit', 'begin-review', 'request-revision', 'submit', 'begin-review'],
      s,
    );
    await invalidate(s.reviewer, 'no longer an eligible reviewer');
    const earlier = await changesOf(cardId);
    const successor = await memberOf(s);
    expectResult(
      await replace(s.owner.token, cardId, replaceBody(6, 'REVIEWER', successor.userId)),
    );
    expect(await cardRow(cardId)).toMatchObject({
      status: 'IN_REVIEW',
      version: 7,
      revisionRequested: false,
      reviewer: successor.userId,
    });
    expect((await changesOf(cardId)).slice(0, -1)).toEqual(earlier);
    // The former reviewer, even made eligible again, has no authority on the card (step 1).
    await makeEligible(s.reviewer);
    expectError(
      await send(s.reviewer.token, cardId, 'approve', stepBody('approve', 7)),
      'FORBIDDEN',
      403,
    );
    expectResult(await send(successor.token, cardId, 'approve', stepBody('approve', 7)));
    expect((await cardRow(cardId)).status).toBe('DONE');
  });

  it('keeps the revision indicator of a card sent back for revision', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(cardId, ['start', 'submit', 'begin-review', 'request-revision'], s);
    await invalidate(s.reviewer, 'removed');
    const successor = await memberOf(s);
    expectResult(
      await replace(s.owner.token, cardId, replaceBody(4, 'REVIEWER', successor.userId)),
    );
    expect(await cardRow(cardId)).toMatchObject({ status: 'IN_PROGRESS', revisionRequested: true });
  });
});

describe('every caller of the authorization matrix', () => {
  const MATRIX: Record<WorkspaceActorState, [number, ErrorCode | 'OK', boolean]> = {
    none: [404, 'NOT_FOUND', false],
    'organization member': [404, 'NOT_FOUND', false],
    'deactivated organization member': [404, 'NOT_FOUND', false],
    'ended in workspace': [404, 'NOT_FOUND', false],
    'deactivated in workspace': [403, 'FORBIDDEN', false],
    'deactivated in organization': [403, 'FORBIDDEN', false],
    'workspace member': [403, 'FORBIDDEN', true],
    'workspace owner': [200, 'OK', true],
    'organization owner': [403, 'FORBIDDEN', true],
    'other workspace owner': [404, 'NOT_FOUND', false],
  };

  it.each(WORKSPACE_ACTOR_STATES)('a caller who is %s gets the matrix cell', async (state) => {
    const s = await setup();
    const caller = await workspaceActorIn(s.workspaceId, s.organizationId, state);
    const [status, code, stored] = MATRIX[state];
    const cardId = await newCard(s);
    await invalidate(s.assignee, 'left');
    const successor = await memberOf(s);
    const before = await stateOf(s, cardId);
    const body = replaceBody(0, 'ASSIGNEE', successor.userId);
    const response = await replace(caller.token, cardId, body);
    if (code === 'OK') {
      expectResult(response);
      expect((await cardRow(cardId)).assignee).toBe(successor.userId);
      return;
    }
    expectError(response, code, status);
    expect(await stateOf(s, cardId)).toEqual(before);
    const receipt = await receiptOf(body.operationId);
    if (stored) {
      expect(receipt).toMatchObject({ status: 'REJECTED', outcomeCode: code });
    } else {
      expect(receipt).toBeUndefined();
    }
  });

  it('refuses the reviewer who is not an owner, and stores it', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await invalidate(s.assignee, 'left');
    const body = replaceBody(0, 'ASSIGNEE', s.reviewer.userId);
    expectError(await replace(s.reviewer.token, cardId, body), 'FORBIDDEN', 403);
    expect(await receiptOf(body.operationId)).toMatchObject({ outcomeCode: 'FORBIDDEN' });
  });
});

describe('a replacement based on an older version (System Design §4.8.2)', () => {
  it('applies after a status change and a metadata edit since its base', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    expectResult(await edit(s.owner.token, cardId, 0));
    await walk(cardId, ['start'], s);
    await invalidate(s.reviewer, 'removed');
    const successor = await memberOf(s);
    const body = replaceBody(0, 'REVIEWER', successor.userId);
    expect(expectResult(await replace(s.owner.token, cardId, body))).toEqual({
      cardId,
      version: 3,
    });
    expect((await changesOf(cardId)).at(-1)).toMatchObject({ base: 0, result: 3 });
  });

  it('records a replacement based before a replacement of the same role', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await invalidate(s.reviewer, 'removed');
    const first = await memberOf(s);
    expectResult(await replace(s.owner.token, cardId, replaceBody(0, 'REVIEWER', first.userId)));
    await invalidate(first, 'removed');
    const before = (await stateOf(s, cardId)) as { revision: number };
    const body = replaceBody(0, 'REVIEWER', (await memberOf(s)).userId);
    await expectConflictRecorded(await replace(s.owner.token, cardId, body), body.operationId);
    expect(await stateOf(s, cardId)).toEqual({ ...before, revision: before.revision + 1 });
  });

  it('applies after a replacement of the other role since its base', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await invalidate(s.assignee, 'left');
    await invalidate(s.reviewer, 'left');
    expectResult(
      await replace(s.owner.token, cardId, replaceBody(0, 'ASSIGNEE', (await memberOf(s)).userId)),
    );
    const body = replaceBody(0, 'REVIEWER', (await memberOf(s)).userId);
    expect(expectResult(await replace(s.owner.token, cardId, body))).toEqual({
      cardId,
      version: 2,
    });
  });

  it('lets a transition based before a replacement apply: a replacement writes no status', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await invalidate(s.reviewer, 'left');
    expectResult(
      await replace(s.owner.token, cardId, replaceBody(0, 'REVIEWER', (await memberOf(s)).userId)),
    );
    expect(
      expectResult(await send(s.assignee.token, cardId, 'start', stepBody('start', 0))),
    ).toEqual({ cardId, version: 2 });
  });

  it('checks the version before the hold, and the hold before the new user', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const outsider = await workspaceActorIn(s.workspaceId, s.organizationId, 'organization member');
    const ahead = replaceBody(5, 'ASSIGNEE', outsider.userId);
    await expectRefused(
      await replace(s.owner.token, cardId, ahead),
      ahead.operationId,
      'STALE_REFRESH',
    );
    const valid = replaceBody(0, 'ASSIGNEE', outsider.userId);
    await expectRefused(
      await replace(s.owner.token, cardId, valid),
      valid.operationId,
      'REPLACEMENT_NOT_ALLOWED',
    );
  });

  // Step 4: a replacement valid at its base and refused now only because of a change since then.
  it('records a replacement whose new user is invalid only because of a replacement since its base', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await invalidate(s.assignee, 'left');
    await invalidate(s.reviewer, 'left');
    const person = await memberOf(s);
    expectResult(await replace(s.owner.token, cardId, replaceBody(0, 'ASSIGNEE', person.userId)));
    const before = (await stateOf(s, cardId)) as { revision: number };
    // Judged on the current card first: the recorded conflict below freezes it.
    const current = replaceBody(1, 'REVIEWER', person.userId);
    await expectRefused(
      await replace(s.owner.token, cardId, current),
      current.operationId,
      'ASSIGNMENT_INVALID',
      'body.newUserId',
    );
    expect(await stateOf(s, cardId)).toEqual(before);
    // At the base the assignee was the person who left, so the same person reviewing was valid.
    const stale = replaceBody(0, 'REVIEWER', person.userId);
    await expectConflictRecorded(await replace(s.owner.token, cardId, stale), stale.operationId);
    expect(await stateOf(s, cardId)).toEqual({ ...before, revision: before.revision + 1 });
  });

  it('records a replacement of a role held at its base and valid only because of a replacement since', async () => {
    const s = await setup();
    const person = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace owner');
    await makeEligible(person);
    const cardId = await newCard(s, {
      assigneeUserId: person.userId,
      reviewerUserId: person.userId,
    });
    await endEpisode(person, 'REMOVED');
    await reenter(s, person, 'MEMBER', true);
    expectResult(
      await replace(s.owner.token, cardId, replaceBody(0, 'REVIEWER', s.reviewer.userId)),
    );
    // Judged on the current card first: the recorded conflict below freezes it.
    const current = replaceBody(1, 'ASSIGNEE', (await memberOf(s)).userId);
    await expectRefused(
      await replace(s.owner.token, cardId, current),
      current.operationId,
      'REPLACEMENT_NOT_ALLOWED',
    );
    const stale = replaceBody(0, 'ASSIGNEE', (await memberOf(s)).userId);
    await expectConflictRecorded(await replace(s.owner.token, cardId, stale), stale.operationId);
  });

  it('refuses a stale replacement already invalid at its base with its own code', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await invalidate(s.assignee, 'left');
    await invalidate(s.reviewer, 'left');
    expectResult(
      await replace(s.owner.token, cardId, replaceBody(0, 'ASSIGNEE', (await memberOf(s)).userId)),
    );
    const outsider = await workspaceActorIn(s.workspaceId, s.organizationId, 'organization member');
    const invalid = replaceBody(0, 'REVIEWER', outsider.userId);
    await expectRefused(
      await replace(s.owner.token, cardId, invalid),
      invalid.operationId,
      'ASSIGNMENT_INVALID',
      'body.newUserId',
    );
  });

  it('refuses a replacement based before the card was cancelled whose new user was invalid at its base', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await invalidate(s.assignee, 'removed');
    expectResult(
      await as(s.owner.token)
        .post(`/cards/${cardId}/cancel`)
        .send(
          await withContext(s.owner.token, cardId, {
            operationId: uuidv7(),
            expectedVersion: 0,
            reason: recordSecret('Reason'),
          }),
        ),
    );
    const outsider = await workspaceActorIn(s.workspaceId, s.organizationId, 'organization member');
    const body = replaceBody(0, 'ASSIGNEE', outsider.userId);
    await expectRefused(
      await replace(s.owner.token, cardId, body),
      body.operationId,
      'ASSIGNMENT_INVALID',
      'body.newUserId',
    );
  });

  it('answers the refusal of its base when it differs from the refusal of the current state', async () => {
    const s = await setup();
    const person = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace owner');
    await makeEligible(person);
    const cardId = await newCard(s, {
      assigneeUserId: person.userId,
      reviewerUserId: person.userId,
    });
    await endEpisode(person, 'REMOVED');
    await reenter(s, person, 'MEMBER', true);
    expectResult(
      await replace(s.owner.token, cardId, replaceBody(0, 'ASSIGNEE', (await memberOf(s)).userId)),
    );
    // Now the reviewer is valid (REPLACEMENT_NOT_ALLOWED); at the base the person would review
    // their own card as a MEMBER (ASSIGNMENT_INVALID).
    const body = replaceBody(0, 'REVIEWER', person.userId);
    await expectRefused(
      await replace(s.owner.token, cardId, body),
      body.operationId,
      'ASSIGNMENT_INVALID',
      'body.newUserId',
    );
  });

  // Step 3: no change since the base wrote the role, so the command runs on the current state.
  it('applies a replacement refused on the state at its base and valid on the current one', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await invalidate(s.assignee, 'removed');
    await invalidate(s.reviewer, 'removed');
    const person = await memberOf(s);
    expectResult(await replace(s.owner.token, cardId, replaceBody(0, 'REVIEWER', person.userId)));
    await invalidate(person, 'no longer an eligible reviewer');
    const successor = await memberOf(s);
    expectResult(
      await replace(s.owner.token, cardId, replaceBody(1, 'REVIEWER', successor.userId)),
    );
    // At version 1 the person reviewed the card, so assigning them to it was a self-review.
    const body = replaceBody(1, 'ASSIGNEE', person.userId);
    expect(expectResult(await replace(s.owner.token, cardId, body))).toEqual({
      cardId,
      version: 3,
    });
    expect(await cardRow(cardId)).toMatchObject({
      assignee: person.userId,
      reviewer: successor.userId,
    });
    expect((await changesOf(cardId)).at(-1)).toMatchObject({ base: 1, result: 3 });
  });

  it('refreshes a version the card never had, after the authority', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await invalidate(s.assignee, 'left');
    const body = replaceBody(5, 'ASSIGNEE', s.owner.userId);
    await expectRefused(
      await replace(s.owner.token, cardId, body),
      body.operationId,
      'STALE_REFRESH',
    );
    const member = await memberOf(s);
    expectError(
      await replace(member.token, cardId, replaceBody(5, 'ASSIGNEE', s.owner.userId)),
      'FORBIDDEN',
      403,
    );
  });
});

describe('the board and the workspace', () => {
  it('refuses an archived board with BOARD_ARCHIVED, after the authority and before the version', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await invalidate(s.assignee, 'left');
    await fixtureClient().query(
      `UPDATE boards SET status = 'ARCHIVED', archived_at = now(), archived_by_user_id = $2
        WHERE id = $1`,
      [s.boardId, s.owner.userId],
    );
    const before = await stateOf(s, cardId);
    const body = replaceBody(0, 'ASSIGNEE', s.owner.userId);
    await expectRefused(
      await replace(s.owner.token, cardId, body),
      body.operationId,
      'BOARD_ARCHIVED',
    );
    expect(await stateOf(s, cardId)).toEqual(before);
    expectError(
      await replace(s.reviewer.token, cardId, replaceBody(0, 'ASSIGNEE', s.owner.userId)),
      'FORBIDDEN',
      403,
    );
    expectError(
      await replace(s.owner.token, cardId, replaceBody(7, 'ASSIGNEE', s.owner.userId)),
      'BOARD_ARCHIVED',
      409,
    );
    // The workspace before the board. No route returns a workspace to pending; the check guards
    // the command all the same.
    await fixtureClient().query(
      `UPDATE workspaces SET status = 'PENDING_ACTIVATION', activated_at = NULL WHERE id = $1`,
      [s.workspaceId],
    );
    const pending = replaceBody(0, 'ASSIGNEE', s.owner.userId);
    await expectRefused(
      await replace(s.owner.token, cardId, pending),
      pending.operationId,
      'WORKSPACE_NOT_ACTIVE',
    );
  });
});

describe('the operation ID and the route', () => {
  it('answers a duplicate with the stored outcome and records nothing more', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await invalidate(s.assignee, 'left');
    const body = replaceBody(0, 'ASSIGNEE', s.owner.userId);
    const first = expectResult(await replace(s.owner.token, cardId, body));
    const after = await stateOf(s, cardId);
    expect(expectResult(await replace(s.owner.token, cardId, body))).toEqual(first);
    expect(await stateOf(s, cardId)).toEqual(after);
    expectError(
      await replace(s.owner.token, cardId, { ...body, newUserId: s.reviewer.userId }),
      'OPERATION_ID_REUSED',
      409,
    );
  });

  it('answers an invalid body with 400, an unknown card with 404, no session with 401, an unverified account with 403, and stores nothing', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const bad = { ...replaceBody(0, 'ASSIGNEE', s.owner.userId), role: 'OWNER' };
    expectError(await replace(s.owner.token, cardId, bad), 'VALIDATION_ERROR', 400);
    const body = replaceBody(0, 'ASSIGNEE', s.owner.userId);
    expectError(await replace(s.owner.token, uuidv7(), body), 'NOT_FOUND', 404);
    expectError(
      await api().post(`/cards/${cardId}/replace-assignment`).send(body),
      'UNAUTHENTICATED',
      401,
    );
    const unverified = await account();
    expectError(await replace(unverified.token, cardId, body), 'EMAIL_NOT_VERIFIED', 403);
    expect(await receiptOf(body.operationId)).toBeUndefined();
    expect(await receiptOf(bad.operationId)).toBeUndefined();
  });

  // D8: a duplicate meets the current read rule before the stored outcome, so a caller who lost
  // access never gets it back, a stored refusal included.
  it.each([
    ['deactivated', 'FORBIDDEN', 403],
    ['ended', 'NOT_FOUND', 404],
  ] as const)(
    'answers a duplicate from an owner whose episode is %s with %s, not the stored outcome',
    async (state, code, status) => {
      const s = await setup();
      const cardId = await newCard(s);
      const other = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace owner');
      const body = replaceBody(0, 'ASSIGNEE', other.userId);
      expectError(await replace(other.token, cardId, body), 'REPLACEMENT_NOT_ALLOWED', 409);
      const receipt = await receiptOf(body.operationId);
      const after = await stateOf(s, cardId);
      await fixtureClient().query(
        state === 'deactivated'
          ? `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now()
              WHERE id = $1`
          : `UPDATE workspace_memberships SET status = 'ENDED', end_reason = 'REMOVED',
                    ended_at = now() WHERE id = $1`,
        [other.workspaceEpisodeId],
      );
      expectError(await replace(other.token, cardId, body), code, status);
      expect(await receiptOf(body.operationId)).toEqual(receipt);
      expect(await stateOf(s, cardId)).toEqual(after);
    },
  );

  it('follows its row of the path table', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await invalidate(s.assignee, 'left');
    const locks: PathLock[] = [];
    useTransactionHooks({
      beforeLock: ({ label, level, table, mode }) => {
        if (label === 'card.replace-assignment') locks.push({ level, table, mode });
      },
    });
    const before = await boardRevision(s.boardId);
    expectResult(await replace(s.owner.token, cardId, replaceBody(0, 'ASSIGNEE', s.owner.userId)));
    expect(locks).toEqual(CARD_PATHS['card.replace-assignment'].locks);
    expect(CARD_PATHS['card.replace-assignment'].advancesBoardRevision).toBe(true);
    expect(await boardRevision(s.boardId)).toBe(before + 1);
  });

  it('counts against card.write: a full limiter answers 429 and stores nothing', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await invalidate(s.assignee, 'left');
    // The owner spent one request on the card's creation.
    for (let count = 0; count < 599; count += 1) {
      rateLimiter().consume('card.write', s.owner.userId, 600, 3600);
    }
    const body = replaceBody(0, 'ASSIGNEE', s.owner.userId);
    expectLimited(await replace(s.owner.token, cardId, body), 3600);
    expect(await receiptOf(body.operationId)).toBeUndefined();
  });
});

it('logs IDs and codes only', async () => {
  const s = await setup();
  const cardId = await newCard(s);
  await invalidate(s.assignee, 'left');
  const mark = logMark();
  const applied = replaceBody(0, 'ASSIGNEE', s.owner.userId);
  expectResult(await replace(s.owner.token, cardId, applied));
  const refused = replaceBody(1, 'ASSIGNEE', s.owner.userId);
  expectError(await replace(s.owner.token, cardId, refused), 'REPLACEMENT_NOT_ALLOWED', 409);
  expect(logged('card.command', mark)).toMatchObject([
    {
      level: INFO,
      command: 'card.replace-assignment',
      status: 'APPLIED',
      code: 'OK',
      cardId,
      operationId: applied.operationId,
      userId: s.owner.userId,
    },
    { level: WARN, status: 'REJECTED', code: 'REPLACEMENT_NOT_ALLOWED', cardId },
  ]);
  expectNoSecretLogged();
});
