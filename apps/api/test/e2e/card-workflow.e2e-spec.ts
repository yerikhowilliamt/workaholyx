// The workflow transitions through HTTP on real PostgreSQL: `POST /cards/:cardId/<command>`
// (FR-16 to FR-19, System Design §4.8.2, §5.1). Only the holder of the step's assignment takes it,
// owners included (FR-17, AC-08); a submission, a completion and a revision carry their text in
// the change that moves the card, or nothing happens (AC-09); every column stays dense; a command
// based on an older version runs only when no change since wrote what it writes. Refusals decided
// under the locks are the operation's stored outcome; a caller who cannot read the card gets 404
// or 403 and nothing is stored. Cards are created through the API; a state no command reaches
// yet (a cancelled card, a metadata edit) is written as a fixture.
import {
  cardCommandResultSchema,
  type ErrorCode,
  successEnvelopeSchema,
} from '@workaholyx/contracts';
import type { Response } from 'supertest';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import type { TransitionCommand } from '../../src/modules/cards/card-workflow.service';
import { CARD_PATHS, type PathLock } from '../support/card-paths';
import {
  cardContextRef,
  insertBoard,
  insertCardChange,
  insertCardFieldChange,
  insertWorkspaceMembership,
} from '../support/fixtures';
import {
  account,
  api,
  as,
  expectError,
  expectFields,
  expectLimited,
  expectNoSecretLogged,
  expectRecorded,
  fixtureClient,
  INFO,
  logged,
  logMark,
  ownedWorkspace,
  rateLimiter,
  recordSecret,
  setupGovernanceApp,
  testDb,
  uniqueBoardName,
  useTransactionHooks,
  verifierOf,
  WORKSPACE_ACTOR_STATES,
  type WorkspaceActor,
  type WorkspaceActorState,
  workspaceActorIn,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

const resultEnvelope = successEnvelopeSchema(cardCommandResultSchema);

const ROUTE: Record<TransitionCommand, string> = {
  'card.start': 'start',
  'card.submit': 'submit',
  'card.complete': 'complete',
  'card.begin-review': 'begin-review',
  'card.request-revision': 'request-revision',
  'card.approve': 'approve',
};

type Status = 'TO_DO' | 'IN_PROGRESS' | 'AWAITING_REVIEW' | 'IN_REVIEW' | 'DONE' | 'CANCELLED';

interface Step {
  readonly role: 'ASSIGNEE' | 'REVIEWER';
  readonly type: string;
  readonly from: Exclude<Status, 'CANCELLED'>;
  readonly to: Status;
}

/** FR-16's steps and the change type ERD §2.3 records for each, written from the documents. */
const STEP: Record<TransitionCommand, Step> = {
  'card.start': { role: 'ASSIGNEE', type: 'STARTED', from: 'TO_DO', to: 'IN_PROGRESS' },
  'card.submit': {
    role: 'ASSIGNEE',
    type: 'SUBMITTED',
    from: 'IN_PROGRESS',
    to: 'AWAITING_REVIEW',
  },
  'card.complete': { role: 'ASSIGNEE', type: 'COMPLETED', from: 'IN_PROGRESS', to: 'DONE' },
  'card.begin-review': {
    role: 'REVIEWER',
    type: 'REVIEW_STARTED',
    from: 'AWAITING_REVIEW',
    to: 'IN_REVIEW',
  },
  'card.request-revision': {
    role: 'REVIEWER',
    type: 'REVISION_REQUESTED',
    from: 'IN_REVIEW',
    to: 'IN_PROGRESS',
  },
  'card.approve': { role: 'REVIEWER', type: 'APPROVED', from: 'IN_REVIEW', to: 'DONE' },
};
const COMMANDS = Object.keys(STEP) as TransitionCommand[];

/** The commands that reach each status from To Do, per review policy (FR-16). */
const REVIEW_PATH: Record<Exclude<Status, 'CANCELLED'>, TransitionCommand[]> = {
  TO_DO: [],
  IN_PROGRESS: ['card.start'],
  AWAITING_REVIEW: ['card.start', 'card.submit'],
  IN_REVIEW: ['card.start', 'card.submit', 'card.begin-review'],
  DONE: ['card.start', 'card.submit', 'card.begin-review', 'card.approve'],
};
const NO_REVIEW_PATH: Partial<Record<Status, TransitionCommand[]>> = {
  TO_DO: [],
  IN_PROGRESS: ['card.start'],
  DONE: ['card.start', 'card.complete'],
};

/** The one step each status allows in each policy (FR-16's table). */
const ALLOWED: Record<'review' | 'noReview', Partial<Record<Status, TransitionCommand[]>>> = {
  review: {
    TO_DO: ['card.start'],
    IN_PROGRESS: ['card.submit'],
    AWAITING_REVIEW: ['card.begin-review'],
    IN_REVIEW: ['card.request-revision', 'card.approve'],
  },
  noReview: { TO_DO: ['card.start'], IN_PROGRESS: ['card.complete'] },
};

/** Every field of a transition's `card.command` line: IDs, the stored status and a code. */
const LOG_FIELDS = [
  'cardId',
  'code',
  'command',
  'event',
  'level',
  'msg',
  'operationId',
  'pid',
  'requestId',
  'service',
  'status',
  'time',
  'userId',
].sort();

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

const makeEligible = async (actor: WorkspaceActor): Promise<void> => {
  await fixtureClient().query(
    'UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1',
    [actor.workspaceEpisodeId],
  );
};

const boardIn = (workspaceId: string, userId: string): Promise<string> =>
  insertBoard(fixtureClient(), {
    workspaceId,
    createdByUserId: userId,
    name: uniqueBoardName(),
  });

/** An ACTIVE board of an ACTIVE workspace with its owner, an assignee and an eligible reviewer. */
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
  const boardId = await boardIn(workspaceId, owner.userId);
  return { organizationId, workspaceId, boardId, owner, assignee, reviewer, review };
}

function expectResult(response: Response): { cardId: string; version: number } {
  expect(response.status).toBe(200);
  const parsed = resultEnvelope.parse(response.body);
  expect(parsed).toMatchObject({ errors: null, code: 'OK', status: 200 });
  return parsed.data;
}

/** A card created by the owner through the API, assigned to the setup's assignee and reviewer. */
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

/** The text a command requires, recorded as a value no log line, receipt or job may hold. */
function textOf(command: TransitionCommand): Record<string, string> {
  if (command === 'card.submit' || command === 'card.complete') {
    return { workSummary: recordSecret(`Summary ${uuidv7()}`) };
  }
  if (command === 'card.request-revision') return { reason: recordSecret(`Reason ${uuidv7()}`) };
  return {};
}

const bodyFor = (
  command: TransitionCommand,
  expectedVersion: number,
  fields: Record<string, unknown> = {},
): Record<string, unknown> => ({
  operationId: uuidv7(),
  expectedVersion,
  ...textOf(command),
  ...fields,
});

const contextRefs = new Map<string, string>();

/**
 * `body` with the card token its sender would hold: the session's own user, at the version the
 * body is based on (the server refuses a token for another version). A client that repeats an
 * operation resends the same body, token included, so the token is made once per operation, user
 * and version. A card ID that is not a UUID gets a token for a random card, so a malformed-path
 * test still answers only the path's field.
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
  const target = /^[0-9a-f-]{36}$/.test(cardId) ? cardId : uuidv7();
  const contextRef =
    contextRefs.get(key) ?? (await cardContextRef(fixtureClient(), actorId, target, { version }));
  contextRefs.set(key, contextRef);
  return { contextRef, ...body };
}

const send = async (token: string, cardId: string, command: TransitionCommand, body: object) =>
  as(token)
    .post(`/cards/${cardId}/${ROUTE[command]}`)
    .send(await withContext(token, cardId, body));

const holder = (s: Setup, command: TransitionCommand): WorkspaceActor =>
  STEP[command].role === 'ASSIGNEE' ? s.assignee : s.reviewer;

interface CardRow {
  readonly status: Status;
  readonly version: number;
  readonly position: number;
  readonly revisionRequested: boolean;
  readonly firstStartedAt: Date | null;
  readonly effectiveCompletedAt: Date | null;
  readonly outcomeChangeId: string | null;
}

async function cardRow(cardId: string): Promise<CardRow> {
  const [row] = await testDb().prisma.$queryRaw<CardRow[]>`
    SELECT status::text AS status, version::integer AS version, column_position AS position,
           revision_requested AS "revisionRequested", first_started_at AS "firstStartedAt",
           effective_completed_at AS "effectiveCompletedAt", outcome_change_id AS "outcomeChangeId"
      FROM cards WHERE id = ${cardId}::uuid`;
  if (row === undefined) throw new Error('No such card.');
  return row;
}

interface ChangeRow {
  readonly id: string;
  readonly sequence: number;
  readonly type: string;
  readonly actor: string;
  readonly fromStatus: string | null;
  readonly toStatus: string | null;
  readonly workSummary: string | null;
  readonly reason: string | null;
  readonly base: number;
  readonly result: number;
  readonly persistedAt: Date;
  readonly disputeClosesAt: Date;
}

async function changesOf(cardId: string): Promise<ChangeRow[]> {
  return testDb().prisma.$queryRaw<ChangeRow[]>`
    SELECT id, sequence::integer AS sequence, change_type::text AS type, actor_user_id AS actor,
           from_status::text AS "fromStatus", to_status::text AS "toStatus",
           work_summary AS "workSummary", reason, base_card_version::integer AS base,
           resulting_card_version::integer AS result, persisted_at AS "persistedAt",
           dispute_closes_at AS "disputeClosesAt"
      FROM card_changes WHERE card_id = ${cardId}::uuid ORDER BY sequence`;
}

/** Everything a refused or unauthorized command must leave as it was. */
async function stateOf(s: Setup, cardId: string): Promise<unknown> {
  const [board] = await testDb().prisma.$queryRaw<{ revision: number }[]>`
    SELECT board_revision::integer AS revision FROM boards WHERE id = ${s.boardId}::uuid`;
  const [jobs] = await testDb().prisma.$queryRaw<{ count: number }[]>`
    SELECT count(*)::integer AS count FROM jobs WHERE payload ->> 'cardId' = ${cardId}`;
  return {
    card: await cardRow(cardId),
    changes: await changesOf(cardId),
    revision: board?.revision,
    jobs: jobs?.count,
  };
}

async function receiptOf(operationId: unknown): Promise<Record<string, unknown> | undefined> {
  const [row] = await testDb().prisma.$queryRaw<Record<string, unknown>[]>`
    SELECT actor_user_id AS "actorUserId", command_type AS "commandType",
           target_type AS "targetType", target_id AS "targetId", card_id AS "cardId",
           status::text AS status, outcome_code AS "outcomeCode", result_ref AS "resultRef"
      FROM operation_receipts WHERE id = ${String(operationId)}::uuid`;
  return row;
}

/** Takes `commands` in order, each by its holder at the card's current version. */
async function walk(s: Setup, cardId: string, commands: readonly TransitionCommand[]) {
  for (const command of commands) {
    const { version } = await cardRow(cardId);
    expectResult(await send(holder(s, command).token, cardId, command, bodyFor(command, version)));
  }
}

/** A card cancelled from To Do, as the cancel command will record it (fixture). */
async function cancelled(s: Setup, cardId: string): Promise<void> {
  const changeId = await insertCardChange(fixtureClient(), {
    cardId,
    changeType: 'CANCELLED',
    actorUserId: s.owner.userId,
    fromStatus: 'TO_DO',
    toStatus: 'CANCELLED',
    reason: 'Fixture reason',
    baseCardVersion: 0,
    resultingCardVersion: 1,
  });
  await fixtureClient().query(
    `UPDATE cards SET status = 'CANCELLED', version = 1, outcome_change_id = $2,
            column_position = 0 WHERE id = $1`,
    [cardId, changeId],
  );
}

/** A metadata edit of `field` after the card's current version, as the edit will record it. */
async function metadataEdit(s: Setup, cardId: string, field: 'TITLE' | 'PRIORITY') {
  const { version } = await cardRow(cardId);
  const changeId = await insertCardChange(fixtureClient(), {
    cardId,
    changeType: 'METADATA_EDITED',
    actorUserId: s.owner.userId,
    baseCardVersion: version,
    resultingCardVersion: version + 1,
  });
  await insertCardFieldChange(fixtureClient(), { changeId, field });
  await fixtureClient().query('UPDATE cards SET version = version + 1 WHERE id = $1', [cardId]);
}

async function positions(boardId: string): Promise<Record<string, Record<string, number>>> {
  const rows = await testDb().prisma.$queryRaw<
    { id: string; status: string; position: number }[]
  >`SELECT id, status::text AS status, column_position AS position FROM cards
     WHERE board_id = ${boardId}::uuid ORDER BY status, column_position`;
  const columns: Record<string, Record<string, number>> = {};
  for (const row of rows) (columns[row.status] ??= {})[row.id] = row.position;
  return columns;
}

function expectDense(columns: Record<string, Record<string, number>>): void {
  for (const column of Object.values(columns)) {
    expect(Object.values(column).sort((a, b) => a - b)).toEqual(
      Object.values(column).map((_, index) => index),
    );
  }
}

describe('the workflow of FR-16', () => {
  it('walks a review-required card through every step, with one change per step and its text', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const steps: TransitionCommand[] = [
      'card.start',
      'card.submit',
      'card.begin-review',
      'card.request-revision',
      'card.submit',
      'card.begin-review',
      'card.approve',
    ];
    const texts: Record<string, string>[] = [];
    let revision = 1;
    for (const [index, command] of steps.entries()) {
      const before = await cardRow(cardId);
      const body = bodyFor(command, before.version);
      texts.push(body as Record<string, string>);
      const result = expectResult(await send(holder(s, command).token, cardId, command, body));
      expect(result).toEqual({ cardId, version: index + 1 });
      revision += 1;
      const [board] = await testDb().prisma.$queryRaw<{ revision: number }[]>`
        SELECT board_revision::integer AS revision FROM boards WHERE id = ${s.boardId}::uuid`;
      expect(board?.revision).toBe(revision);
      expect(await receiptOf(body.operationId)).toEqual({
        actorUserId: holder(s, command).userId,
        commandType: command,
        targetType: 'card',
        targetId: cardId,
        cardId,
        status: 'APPLIED',
        outcomeCode: 'OK',
        resultRef: { cardId, version: index + 1 },
      });
      const after = await cardRow(cardId);
      // The revision indicator is set by a request for revision and cleared by the resubmission.
      expect(after.revisionRequested).toBe(command === 'card.request-revision');
      // Only the approval completes the card.
      if (command !== 'card.approve') {
        expect([after.effectiveCompletedAt, after.outcomeChangeId]).toEqual([null, null]);
      }
    }

    const changes = await changesOf(cardId);
    expect(
      changes.map(({ sequence, type, actor, fromStatus, toStatus, base, result }) => ({
        sequence,
        type,
        actor,
        fromStatus,
        toStatus,
        base,
        result,
      })),
    ).toEqual([
      expect.objectContaining({ sequence: 1, type: 'CREATED' }),
      ...steps.map((command, index) => ({
        sequence: index + 2,
        type: STEP[command].type,
        actor: holder(s, command).userId,
        fromStatus: STEP[command].from,
        toStatus: STEP[command].to,
        base: index,
        result: index + 1,
      })),
    ]);
    // Each step holds its own text: the first summary survives the resubmission (FR-18, AC-09).
    expect(changes.slice(1).map((change) => [change.workSummary, change.reason])).toEqual(
      texts.map((body) => [body.workSummary ?? null, body.reason ?? null]),
    );
    for (const change of changes) {
      expect(change.disputeClosesAt.getTime() - change.persistedAt.getTime()).toBe(
        (168 * 3600 + 60) * 1000,
      );
    }
    const jobs = await testDb().prisma.$queryRaw<{ payload: unknown; key: string }[]>`
      SELECT payload, idempotency_key AS key FROM jobs
       WHERE type = 'VERIFY_CHANGE_ANCHOR' AND payload ->> 'cardId' = ${cardId} ORDER BY key`;
    expect(jobs).toEqual(
      changes
        .map((change) => ({
          payload: { changeId: change.id, cardId },
          key: `VERIFY_CHANGE_ANCHOR:${change.id}`,
        }))
        .sort((a, b) => (a.key < b.key ? -1 : 1)),
    );

    const started = changes.find((change) => change.type === 'STARTED');
    const approved = changes.find((change) => change.type === 'APPROVED');
    expect(await cardRow(cardId)).toEqual({
      status: 'DONE',
      version: 7,
      position: 0,
      revisionRequested: false,
      firstStartedAt: started?.persistedAt,
      effectiveCompletedAt: approved?.persistedAt,
      outcomeChangeId: approved?.id,
    });
  });

  it('walks a card where review is off: start, then complete with a summary', async () => {
    const s = await setup(false);
    const cardId = await newCard(s);
    await walk(s, cardId, ['card.start']);
    expect(await cardRow(cardId)).toMatchObject({
      effectiveCompletedAt: null,
      outcomeChangeId: null,
    });
    const body = bodyFor('card.complete', 1);
    expect(expectResult(await send(s.assignee.token, cardId, 'card.complete', body))).toEqual({
      cardId,
      version: 2,
    });
    const changes = await changesOf(cardId);
    const completed = changes.at(-1);
    expect(completed).toMatchObject({
      type: 'COMPLETED',
      fromStatus: 'IN_PROGRESS',
      toStatus: 'DONE',
      workSummary: body.workSummary,
      reason: null,
    });
    expect(await cardRow(cardId)).toMatchObject({
      status: 'DONE',
      firstStartedAt: changes[1]?.persistedAt,
      effectiveCompletedAt: completed?.persistedAt,
      outcomeChangeId: completed?.id,
    });
  });

  it('sets the first start once: a revision does not start the card again', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(s, cardId, ['card.start']);
    const { firstStartedAt } = await cardRow(cardId);
    expect(firstStartedAt).toEqual((await changesOf(cardId))[1]?.persistedAt);
    await walk(s, cardId, ['card.submit', 'card.begin-review', 'card.request-revision']);
    expect(await cardRow(cardId)).toMatchObject({ status: 'IN_PROGRESS', firstStartedAt });
    // A card that is back in To Do with a first start (a state no command reaches yet) keeps it.
    await fixtureClient().query(
      `UPDATE cards SET status = 'TO_DO', revision_requested = false, column_position = 0
        WHERE id = $1`,
      [cardId],
    );
    const { version } = await cardRow(cardId);
    expectResult(
      await send(s.assignee.token, cardId, 'card.start', bodyFor('card.start', version)),
    );
    expect((await cardRow(cardId)).firstStartedAt).toEqual(firstStartedAt);
  });

  it('lets an owner assigned as both assignee and reviewer review their own work (FR-17, AC-08)', async () => {
    const s = await setup();
    const cardId = await newCard(s, {
      assigneeUserId: s.owner.userId,
      reviewerUserId: s.owner.userId,
    });
    for (const command of [
      'card.start',
      'card.submit',
      'card.begin-review',
      'card.request-revision',
      'card.submit',
      'card.begin-review',
      'card.approve',
    ] as const) {
      const { version } = await cardRow(cardId);
      expectResult(await send(s.owner.token, cardId, command, bodyFor(command, version)));
    }
    expect((await cardRow(cardId)).status).toBe('DONE');
  });

  it('refuses an assigned Organization Owner whose workspace episode ended, and stores it', async () => {
    const s = await setup();
    const organizationOwner = await workspaceActorIn(
      s.workspaceId,
      s.organizationId,
      'organization owner',
    );
    const episodeId = await insertWorkspaceMembership(fixtureClient(), {
      workspaceId: s.workspaceId,
      organizationId: s.organizationId,
      userId: organizationOwner.userId,
      organizationMembershipId: organizationOwner.episodeId ?? undefined,
    });
    const cardId = await newCard(s, { assigneeUserId: organizationOwner.userId });
    await fixtureClient().query(
      `UPDATE workspace_memberships SET status = 'ENDED', end_reason = 'REMOVED', ended_at = now()
        WHERE id = $1`,
      [episodeId],
    );
    // The Organization Owner still reads the card, but no longer holds a workspace episode.
    const body = bodyFor('card.start', 0);
    expectError(await send(organizationOwner.token, cardId, 'card.start', body), 'FORBIDDEN', 403);
    expect(await receiptOf(body.operationId)).toMatchObject({
      status: 'REJECTED',
      outcomeCode: 'FORBIDDEN',
    });
    expect((await cardRow(cardId)).status).toBe('TO_DO');
  });

  it('refuses the assignee a review step and the reviewer a work step, and stores it (FR-17)', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const refused = bodyFor('card.start', 0);
    const before = await stateOf(s, cardId);
    expectError(await send(s.reviewer.token, cardId, 'card.start', refused), 'FORBIDDEN', 403);
    expect(await receiptOf(refused.operationId)).toMatchObject({
      status: 'REJECTED',
      outcomeCode: 'FORBIDDEN',
    });
    expect(await stateOf(s, cardId)).toEqual(before);
    await walk(s, cardId, ['card.start', 'card.submit']);
    const review = bodyFor('card.begin-review', 2);
    expectError(
      await send(s.assignee.token, cardId, 'card.begin-review', review),
      'FORBIDDEN',
      403,
    );
    expect((await cardRow(cardId)).status).toBe('AWAITING_REVIEW');
  });

  it('answers 403 for a review step where review is off: the card has no reviewer', async () => {
    const s = await setup(false);
    const cardId = await newCard(s);
    for (const command of ['card.begin-review', 'card.request-revision', 'card.approve'] as const) {
      expectError(
        await send(s.owner.token, cardId, command, bodyFor(command, 0)),
        'FORBIDDEN',
        403,
      );
    }
  });
});

describe('a step the status does not allow', () => {
  const CASES: [string, boolean, Status][] = [
    ...(['TO_DO', 'IN_PROGRESS', 'AWAITING_REVIEW', 'IN_REVIEW', 'DONE', 'CANCELLED'] as const).map(
      (status): [string, boolean, Status] => ['review required', true, status],
    ),
    ...(['TO_DO', 'IN_PROGRESS', 'DONE', 'CANCELLED'] as const).map(
      (status): [string, boolean, Status] => ['review off', false, status],
    ),
  ];

  it.each(CASES)(
    '%s, from %s: every other command answers CARD_TRANSITION_NOT_ALLOWED and is stored',
    async (_, review, status) => {
      const s = await setup(review);
      const cardId = await newCard(s);
      if (status === 'CANCELLED') await cancelled(s, cardId);
      else await walk(s, cardId, (review ? REVIEW_PATH : NO_REVIEW_PATH)[status] ?? []);
      const allowed = ALLOWED[review ? 'review' : 'noReview'][status] ?? [];
      // Where review is off no one holds a review assignment: those steps are 403, tested above.
      const refused = COMMANDS.filter(
        (command) => !allowed.includes(command) && (review || STEP[command].role === 'ASSIGNEE'),
      );
      expect(refused.length).toBeGreaterThan(0);
      const before = await stateOf(s, cardId);
      for (const command of refused) {
        const body = bodyFor(command, (await cardRow(cardId)).version);
        const response = await send(holder(s, command).token, cardId, command, body);
        expectError(response, 'CARD_TRANSITION_NOT_ALLOWED', 409);
        expect(await receiptOf(body.operationId)).toMatchObject({
          status: 'REJECTED',
          outcomeCode: 'CARD_TRANSITION_NOT_ALLOWED',
          resultRef: null,
        });
      }
      expect(await stateOf(s, cardId)).toEqual(before);
    },
  );
});

describe('every caller of the authorization matrix', () => {
  const MATRIX: Record<WorkspaceActorState, [number, ErrorCode, boolean]> = {
    none: [404, 'NOT_FOUND', false],
    'organization member': [404, 'NOT_FOUND', false],
    'deactivated organization member': [404, 'NOT_FOUND', false],
    'ended in workspace': [404, 'NOT_FOUND', false],
    'deactivated in workspace': [403, 'FORBIDDEN', false],
    'deactivated in organization': [403, 'FORBIDDEN', false],
    'workspace member': [403, 'FORBIDDEN', true],
    'workspace owner': [403, 'FORBIDDEN', true],
    'organization owner': [403, 'FORBIDDEN', true],
    'other workspace owner': [404, 'NOT_FOUND', false],
  };

  it.each(WORKSPACE_ACTOR_STATES)(
    'a caller who is %s and not assigned gets the matrix cell for every step',
    async (state) => {
      const s = await setup();
      const caller = await workspaceActorIn(s.workspaceId, s.organizationId, state);
      const [status, code, stored] = MATRIX[state];
      const cardId = await newCard(s);
      for (const command of REVIEW_PATH.DONE.slice(0, 3).concat(['card.request-revision'])) {
        const before = await stateOf(s, cardId);
        const body = bodyFor(command, (await cardRow(cardId)).version);
        expectError(await send(caller.token, cardId, command, body), code, status);
        expect(await stateOf(s, cardId)).toEqual(before);
        const receipt = await receiptOf(body.operationId);
        if (stored) {
          expect(receipt).toMatchObject({ status: 'REJECTED', outcomeCode: code });
        } else {
          expect(receipt).toBeUndefined();
        }
        await walk(s, cardId, [command]);
      }
      // From In Progress after the revision: the approval path.
      await walk(s, cardId, ['card.submit', 'card.begin-review']);
      const approval = bodyFor('card.approve', (await cardRow(cardId)).version);
      expectError(await send(caller.token, cardId, 'card.approve', approval), code, status);
      expect((await cardRow(cardId)).status).toBe('IN_REVIEW');
    },
  );

  it.each(WORKSPACE_ACTOR_STATES)(
    'where review is off, a caller who is %s and not assigned gets the matrix cell for complete',
    async (state) => {
      const s = await setup(false);
      const caller = await workspaceActorIn(s.workspaceId, s.organizationId, state);
      const [status, code, stored] = MATRIX[state];
      const cardId = await newCard(s);
      await walk(s, cardId, ['card.start']);
      const before = await stateOf(s, cardId);
      const body = bodyFor('card.complete', 1);
      expectError(await send(caller.token, cardId, 'card.complete', body), code, status);
      expect(await stateOf(s, cardId)).toEqual(before);
      const receipt = await receiptOf(body.operationId);
      if (stored) {
        expect(receipt).toMatchObject({ status: 'REJECTED', outcomeCode: code });
      } else {
        expect(receipt).toBeUndefined();
      }
    },
  );
});

describe('texts required with their step (V-02, AC-09)', () => {
  it.each([
    ['card.submit', 'workSummary', true],
    ['card.complete', 'workSummary', false],
    ['card.request-revision', 'reason', true],
  ] as const)(
    '%s without a nonblank %s answers 400 and changes nothing',
    async (command, field, review) => {
      const s = await setup(review);
      const cardId = await newCard(s);
      await walk(s, cardId, review ? REVIEW_PATH[STEP[command].from] : ['card.start']);
      const before = await stateOf(s, cardId);
      const { version } = await cardRow(cardId);
      for (const text of [undefined, '', '   ', ' \n\t ', '\u0085']) {
        const body = bodyFor(command, version, { [field]: text });
        expectFields(await send(holder(s, command).token, cardId, command, body), [
          `body.${field}`,
        ]);
        expect(await receiptOf(body.operationId)).toBeUndefined();
      }
      expect(await stateOf(s, cardId)).toEqual(before);
    },
  );
});

describe('the shared order of the columns', () => {
  it('puts a moved card at the end of its new column and closes the gap it left', async () => {
    const s = await setup();
    const a = await newCard(s);
    const b = await newCard(s);
    const c = await newCard(s);
    expect(await positions(s.boardId)).toEqual({ TO_DO: { [a]: 0, [b]: 1, [c]: 2 } });
    await walk(s, b, ['card.start']);
    expect(await positions(s.boardId)).toEqual({
      TO_DO: { [a]: 0, [c]: 1 },
      IN_PROGRESS: { [b]: 0 },
    });
    await walk(s, a, ['card.start']);
    expect(await positions(s.boardId)).toEqual({
      TO_DO: { [c]: 0 },
      IN_PROGRESS: { [b]: 0, [a]: 1 },
    });
    await walk(s, b, ['card.submit']);
    await walk(s, c, ['card.start', 'card.submit']);
    await walk(s, b, ['card.begin-review', 'card.request-revision']);
    const columns = await positions(s.boardId);
    expect(columns).toEqual({
      IN_PROGRESS: { [a]: 0, [b]: 1 },
      AWAITING_REVIEW: { [c]: 0 },
    });
    expectDense(columns);
  });
});

// Steps 4 and 5 (System Design §4.8.2): a command that overlaps a change recorded after its context
// is no longer refused with STALE_REFRESH; it is recorded as an objection (DISPUTE_RECORDED).
describe('a command based on an older version (System Design §4.8.2 steps 2 to 4)', () => {
  it('records a second step from the same base as an objection and stores it', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    expectResult(await send(s.assignee.token, cardId, 'card.start', bodyFor('card.start', 0)));
    const again = bodyFor('card.start', 0);
    const before = (await stateOf(s, cardId)) as { revision: number; card: unknown };
    const recorded = expectRecorded(await send(s.assignee.token, cardId, 'card.start', again));
    expect(recorded).toMatchObject({ cardId, version: 1 });
    expect(await receiptOf(again.operationId)).toMatchObject({
      status: 'DISPUTE_RECORDED',
      outcomeCode: 'DISPUTE_RECORDED',
    });
    // Nothing of the card changed; only the open case moved the board's revision.
    const after = (await stateOf(s, cardId)) as { revision: number; card: unknown };
    expect(after).toEqual({ ...before, revision: before.revision + 1 });
  });

  it('approve against a request for revision from the same base (V-03): the later one is recorded', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(s, cardId, REVIEW_PATH.IN_REVIEW);
    const base = (await cardRow(cardId)).version;
    expectResult(
      await send(s.reviewer.token, cardId, 'card.approve', bodyFor('card.approve', base)),
    );
    const revision = bodyFor('card.request-revision', base);
    expectRecorded(await send(s.reviewer.token, cardId, 'card.request-revision', revision));
    expect((await cardRow(cardId)).status).toBe('DONE');
  });

  it('applies a step whose base is behind a change that wrote another element', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await metadataEdit(s, cardId, 'PRIORITY');
    const body = bodyFor('card.start', 0);
    expect(expectResult(await send(s.assignee.token, cardId, 'card.start', body))).toEqual({
      cardId,
      version: 2,
    });
    // It applies to the card as it is now and records the version it was based on (ERD §2.3).
    expect((await changesOf(cardId)).at(-1)).toMatchObject({ type: 'STARTED', base: 0, result: 2 });
    // A later command is judged against the versions a change resulted in, not its base: the
    // start (base 0, result 2) wrote the status after version 1.
    const stale = bodyFor('card.submit', 1);
    expectRecorded(await send(s.assignee.token, cardId, 'card.submit', stale));
    expect((await cardRow(cardId)).status).toBe('IN_PROGRESS');
  });

  it.each(['TITLE', 'PRIORITY'] as const)(
    'records a submission based before an edit of %s: a submission locks the metadata',
    async (field) => {
      const s = await setup();
      const cardId = await newCard(s);
      await walk(s, cardId, ['card.start']);
      await metadataEdit(s, cardId, field);
      const stale = bodyFor('card.submit', 1);
      expectRecorded(await send(s.assignee.token, cardId, 'card.submit', stale));
      expect((await cardRow(cardId)).status).toBe('IN_PROGRESS');
      // Based on the edit, it applies (a card of its own: the case above froze this one).
      const other = await newCard(s);
      await walk(s, other, ['card.start']);
      await metadataEdit(s, other, field);
      expectResult(await send(s.assignee.token, other, 'card.submit', bodyFor('card.submit', 2)));
    },
  );

  it('refuses an expected version the card never had', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const body = bodyFor('card.start', 1);
    expectError(await send(s.assignee.token, cardId, 'card.start', body), 'STALE_REFRESH', 409);
    expect((await cardRow(cardId)).status).toBe('TO_DO');
  });

  it.each([
    ['card.complete', true, 0],
    ['card.submit', false, 0],
    ['card.complete', true, 5],
    ['card.submit', false, 5],
  ] as const)(
    'checks the review policy before the version: %s where it is not a step (review %s), based on version %s',
    async (command, review, expectedVersion) => {
      const s = await setup(review);
      const cardId = await newCard(s);
      await walk(s, cardId, ['card.start']);
      const body = bodyFor(command, expectedVersion);
      const before = await stateOf(s, cardId);
      expectError(
        await send(s.assignee.token, cardId, command, body),
        'CARD_TRANSITION_NOT_ALLOWED',
        409,
      );
      expect(await receiptOf(body.operationId)).toMatchObject({
        status: 'REJECTED',
        outcomeCode: 'CARD_TRANSITION_NOT_ALLOWED',
      });
      expect(await stateOf(s, cardId)).toEqual(before);
    },
  );

  it('checks the authority before the version: a stale caller without it gets 403', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(s, cardId, ['card.start']);
    const body = bodyFor('card.start', 0);
    expectError(await send(s.reviewer.token, cardId, 'card.start', body), 'FORBIDDEN', 403);
  });
});

describe('the board and the workspace', () => {
  it('refuses an archived board with BOARD_ARCHIVED after the authority check, before the version', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await fixtureClient().query(
      `UPDATE boards SET status = 'ARCHIVED', archived_at = now(), archived_by_user_id = $2
        WHERE id = $1`,
      [s.boardId, s.owner.userId],
    );
    const before = await stateOf(s, cardId);
    const body = bodyFor('card.start', 0);
    expectError(await send(s.assignee.token, cardId, 'card.start', body), 'BOARD_ARCHIVED', 409);
    expect(await receiptOf(body.operationId)).toMatchObject({ outcomeCode: 'BOARD_ARCHIVED' });
    expectError(
      await send(s.assignee.token, cardId, 'card.start', bodyFor('card.start', 7)),
      'BOARD_ARCHIVED',
      409,
    );
    expectError(
      await send(s.owner.token, cardId, 'card.start', bodyFor('card.start', 0)),
      'FORBIDDEN',
      403,
    );
    expect(await stateOf(s, cardId)).toEqual(before);
  });

  // No route returns a workspace to pending; the check guards the command all the same.
  it('refuses a card of a pending workspace with WORKSPACE_NOT_ACTIVE, before the board', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await fixtureClient().query(
      `UPDATE boards SET status = 'ARCHIVED', archived_at = now(), archived_by_user_id = $2
        WHERE id = $1`,
      [s.boardId, s.owner.userId],
    );
    await fixtureClient().query(
      `UPDATE workspaces SET status = 'PENDING_ACTIVATION', activated_at = NULL WHERE id = $1`,
      [s.workspaceId],
    );
    const body = bodyFor('card.start', 0);
    expectError(
      await send(s.assignee.token, cardId, 'card.start', body),
      'WORKSPACE_NOT_ACTIVE',
      409,
    );
    expect(await receiptOf(body.operationId)).toMatchObject({
      status: 'REJECTED',
      outcomeCode: 'WORKSPACE_NOT_ACTIVE',
    });
    expect((await cardRow(cardId)).status).toBe('TO_DO');
  });
});

describe('the operation ID', () => {
  it('answers a duplicate with the stored outcome and records nothing more', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const body = bodyFor('card.start', 0);
    const first = expectResult(await send(s.assignee.token, cardId, 'card.start', body));
    const after = await stateOf(s, cardId);
    expect(expectResult(await send(s.assignee.token, cardId, 'card.start', body))).toEqual(first);
    expect(await stateOf(s, cardId)).toEqual(after);
    // Another body, another command or another card under the same ID is another intent.
    expectError(
      await send(s.assignee.token, cardId, 'card.start', { ...body, expectedVersion: 1 }),
      'OPERATION_ID_REUSED',
      409,
    );
    expectError(
      await send(s.assignee.token, cardId, 'card.approve', body),
      'OPERATION_ID_REUSED',
      409,
    );
    const other = await newCard(s);
    expectError(
      await send(s.assignee.token, other, 'card.start', body),
      'OPERATION_ID_REUSED',
      409,
    );
    expect((await cardRow(other)).status).toBe('TO_DO');
  });

  it('answers a duplicate of a stored refusal with the same envelope', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const body = bodyFor('card.approve', 0);
    expectError(
      await send(s.reviewer.token, cardId, 'card.approve', body),
      'CARD_TRANSITION_NOT_ALLOWED',
      409,
    );
    expectError(
      await send(s.reviewer.token, cardId, 'card.approve', body),
      'CARD_TRANSITION_NOT_ALLOWED',
      409,
    );
  });

  it('answers a duplicate from a caller who can no longer read the card with 403', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const body = bodyFor('card.start', 0);
    expectResult(await send(s.assignee.token, cardId, 'card.start', body));
    await fixtureClient().query(
      `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now()
        WHERE id = $1`,
      [s.assignee.workspaceEpisodeId],
    );
    expectError(await send(s.assignee.token, cardId, 'card.start', body), 'FORBIDDEN', 403);
  });
});

describe('the route', () => {
  it('answers an unknown card with 404 and stores nothing', async () => {
    const s = await setup();
    const body = bodyFor('card.start', 0);
    expectError(await send(s.assignee.token, uuidv7(), 'card.start', body), 'NOT_FOUND', 404);
    expect(await receiptOf(body.operationId)).toBeUndefined();
  });

  it('answers 401 without a session and 403 EMAIL_NOT_VERIFIED for an unverified account', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const body = bodyFor('card.start', 0);
    expectError(await api().post(`/cards/${cardId}/start`).send(body), 'UNAUTHENTICATED', 401);
    const unverified = await account();
    expectError(
      await send(unverified.token, cardId, 'card.start', body),
      'EMAIL_NOT_VERIFIED',
      403,
    );
    expect(await receiptOf(body.operationId)).toBeUndefined();
  });

  it.each(COMMANDS)(
    '%s answers 401 without a session and 403 EMAIL_NOT_VERIFIED for an unverified account',
    async (command) => {
      const s = await setup(command !== 'card.complete');
      const cardId = await newCard(s);
      const body = bodyFor(command, 0);
      expectError(
        await api().post(`/cards/${cardId}/${ROUTE[command]}`).send(body),
        'UNAUTHENTICATED',
        401,
      );
      const unverified = await account();
      expectError(await send(unverified.token, cardId, command, body), 'EMAIL_NOT_VERIFIED', 403);
      expect(await receiptOf(body.operationId)).toBeUndefined();
    },
  );

  it('answers a malformed body and a malformed card ID with their field paths', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    expectFields(
      await send(s.assignee.token, cardId, 'card.submit', {
        operationId: 'id',
        expectedVersion: -1,
        workSummary: ' ',
      }),
      ['body.expectedVersion', 'body.operationId', 'body.workSummary'],
    );
    expectFields(await send(s.assignee.token, 'card', 'card.start', bodyFor('card.start', 0)), [
      'params.cardId',
    ]);
  });

  it.each(COMMANDS)('%s follows its row of the path table', async (command) => {
    const s = await setup(command !== 'card.complete');
    const cardId = await newCard(s);
    const from = STEP[command].from;
    await walk(s, cardId, command === 'card.complete' ? ['card.start'] : REVIEW_PATH[from]);
    const locks: PathLock[] = [];
    useTransactionHooks({
      beforeLock: ({ label, level, table, mode }) => {
        if (label === command) locks.push({ level, table, mode });
      },
    });
    const before = (await stateOf(s, cardId)) as { revision: number };
    const { version } = await cardRow(cardId);
    expectResult(await send(holder(s, command).token, cardId, command, bodyFor(command, version)));
    const path = CARD_PATHS[command];
    expect(locks).toEqual(path.locks);
    const after = (await stateOf(s, cardId)) as { revision: number };
    expect(after.revision - before.revision).toBe(path.advancesBoardRevision ? 1 : 0);
  });

  it('anchors the change in the last statement, with the completion time of an approval', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(s, cardId, REVIEW_PATH.IN_REVIEW);
    const body = bodyFor('card.approve', 3);
    expectResult(await send(s.reviewer.token, cardId, 'card.approve', body));
    const rows = await testDb().prisma.$queryRaw<{ name: string; tx: string; statement: number }[]>`
      SELECT 'change' AS name, xmin::text AS tx, cmin::text::int AS statement
        FROM card_changes WHERE card_id = ${cardId}::uuid AND change_type = 'APPROVED'
      UNION ALL SELECT 'receipt', xmin::text, cmin::text::int
        FROM operation_receipts WHERE id = ${String(body.operationId)}::uuid
      UNION ALL SELECT 'card', xmin::text, cmin::text::int FROM cards WHERE id = ${cardId}::uuid
      UNION ALL SELECT 'job', j.xmin::text, j.cmin::text::int
        FROM jobs j JOIN card_changes ch ON ch.id::text = j.payload ->> 'changeId'
       WHERE ch.card_id = ${cardId}::uuid AND ch.change_type = 'APPROVED'
      UNION ALL SELECT 'board', xmin::text, cmin::text::int FROM boards WHERE id = ${s.boardId}::uuid`;
    expect(rows.map((row) => row.name).sort()).toEqual(
      ['board', 'card', 'change', 'job', 'receipt'].sort(),
    );
    expect(new Set(rows.map((row) => row.tx)).size).toBe(1);
    const anchor = rows.find((row) => row.name === 'change')?.statement ?? -1;
    const statementOf = (name: string) => rows.find((row) => row.name === name)?.statement;
    // The card takes the anchored time in the same statement.
    expect(statementOf('card')).toBe(anchor);
    for (const name of ['receipt', 'job', 'board']) {
      expect({ name, before: (statementOf(name) ?? anchor) < anchor }).toEqual({
        name,
        before: true,
      });
    }
  });

  it('allows 600 card commands per account in an hour, then answers 429 and stores nothing', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    for (let count = 0; count < 599; count += 1) {
      rateLimiter().consume('card.write', s.assignee.userId, 600, 3600);
    }
    expectResult(await send(s.assignee.token, cardId, 'card.start', bodyFor('card.start', 0)));
    const refused = bodyFor('card.submit', 1);
    expectLimited(await send(s.assignee.token, cardId, 'card.submit', refused), 3600);
    expect(await receiptOf(refused.operationId)).toBeUndefined();
  });

  it.each(COMMANDS)('%s counts against card.write: a full limiter answers 429', async (command) => {
    const s = await setup(command !== 'card.complete');
    const cardId = await newCard(s);
    const caller = holder(s, command);
    for (let count = 0; count < 600; count += 1) {
      rateLimiter().consume('card.write', caller.userId, 600, 3600);
    }
    const body = bodyFor(command, 0);
    expectLimited(await send(caller.token, cardId, command, body), 3600);
    expect(await receiptOf(body.operationId)).toBeUndefined();
  });
});

it('logs IDs and codes only, and stores no text in a receipt or a job', async () => {
  const s = await setup();
  const cardId = await newCard(s);
  await walk(s, cardId, ['card.start']);
  const mark = logMark();
  const applied = bodyFor('card.submit', 1);
  expectResult(await send(s.assignee.token, cardId, 'card.submit', applied));
  const refused = bodyFor('card.submit', 1);
  expectRecorded(await send(s.assignee.token, cardId, 'card.submit', refused));
  const lines = logged('card.command', mark);
  expect(lines).toMatchObject([
    {
      level: INFO,
      command: 'card.submit',
      status: 'APPLIED',
      code: 'OK',
      cardId,
      operationId: applied.operationId,
      userId: s.assignee.userId,
    },
    {
      level: INFO,
      command: 'card.submit',
      status: 'DISPUTE_RECORDED',
      code: 'DISPUTE_RECORDED',
      cardId,
      operationId: refused.operationId,
    },
  ]);
  for (const line of lines) expect(Object.keys(line).sort()).toEqual(LOG_FIELDS);
  expect(await receiptOf(applied.operationId)).toMatchObject({
    resultRef: { cardId, version: 2 },
  });
  const texts = await testDb().prisma.$queryRaw<{ found: number }[]>`
    SELECT count(*)::integer AS found FROM jobs j, operation_receipts r
     WHERE j.payload::text LIKE ${`%${String(applied.workSummary)}%`}
        OR r.result_ref::text LIKE ${`%${String(applied.workSummary)}%`}`;
  expect(texts[0]?.found).toBe(0);
  expectNoSecretLogged();
});
