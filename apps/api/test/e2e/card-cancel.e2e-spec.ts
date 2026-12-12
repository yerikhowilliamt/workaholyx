// Cancellation through HTTP on real PostgreSQL: `POST /cards/:cardId/cancel` (FR-32, AC-20). Any
// effective Workspace Owner cancels an unfinished card, assigned or not, with a nonblank reason;
// the card goes to the end of the Cancelled column, its CANCELLED change holds the reason and
// becomes the card's outcome, distinct from Done. A finished card cannot be cancelled. Refusals
// decided under the locks are the operation's stored outcome; a caller who cannot read the card
// gets 404 or 403 and nothing is stored. Cards are created and moved through the API.
import {
  cardCommandResultSchema,
  type ErrorCode,
  successEnvelopeSchema,
} from '@workaholyx/contracts';
import type { Response } from 'supertest';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { CARD_PATHS, type PathLock } from '../support/card-paths';
import { cardContextRef, insertBoard } from '../support/fixtures';
import {
  account,
  api,
  as,
  expectError,
  expectRecorded,
  expectFields,
  expectLimited,
  expectNoSecretLogged,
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
  WARN,
  WORKSPACE_ACTOR_STATES,
  type WorkspaceActor,
  type WorkspaceActorState,
  workspaceActorIn,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

const resultEnvelope = successEnvelopeSchema(cardCommandResultSchema);

type Status = 'TO_DO' | 'IN_PROGRESS' | 'AWAITING_REVIEW' | 'IN_REVIEW' | 'DONE' | 'CANCELLED';
type Step = 'start' | 'submit' | 'complete' | 'begin-review' | 'request-revision' | 'approve';

interface Setup {
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly boardId: string;
  /** An effective Workspace Owner, eligible to review, assigned to nothing unless a test says so. */
  readonly owner: WorkspaceActor;
  readonly assignee: WorkspaceActor;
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

function expectResult(response: Response): { cardId: string; version: number } {
  expect(response.status).toBe(200);
  const parsed = resultEnvelope.parse(response.body);
  expect(parsed).toMatchObject({ errors: null, code: 'OK', status: 200 });
  return parsed.data;
}

async function newCard(s: Setup, assigneeUserId = s.assignee.userId): Promise<string> {
  const response = await as(s.owner.token)
    .post(`/boards/${s.boardId}/cards`)
    .send({
      operationId: uuidv7(),
      title: recordSecret(`Card ${uuidv7()}`),
      assigneeUserId,
      ...(s.review ? { reviewerUserId: s.reviewer.userId } : {}),
    });
  return expectResult(response).cardId;
}

const cancelBody = (expectedVersion: number, fields: object = {}): Record<string, unknown> => ({
  operationId: uuidv7(),
  expectedVersion,
  reason: recordSecret(`Reason ${uuidv7()}`),
  ...fields,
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

const cancel = async (token: string, cardId: string, body: object) =>
  as(token)
    .post(`/cards/${cardId}/cancel`)
    .send(await withContext(token, cardId, body));

/** Takes FR-16 steps in order, each by the holder of its assignment, at the current version. */
async function walk(s: Setup, cardId: string, steps: readonly Step[], assignee = s.assignee) {
  for (const step of steps) {
    const { version } = await cardRow(cardId);
    const reviewStep = ['begin-review', 'request-revision', 'approve'].includes(step);
    const text =
      step === 'submit' || step === 'complete'
        ? { workSummary: recordSecret(`Summary ${uuidv7()}`) }
        : step === 'request-revision'
          ? { reason: recordSecret(`Revision ${uuidv7()}`) }
          : {};
    const actor = reviewStep ? s.reviewer : assignee;
    expectResult(
      await as(actor.token)
        .post(`/cards/${cardId}/${step}`)
        .send(
          await withContext(actor.token, cardId, {
            operationId: uuidv7(),
            expectedVersion: version,
            ...text,
          }),
        ),
    );
  }
}

const PATH_TO: Record<Exclude<Status, 'CANCELLED'>, Step[]> = {
  TO_DO: [],
  IN_PROGRESS: ['start'],
  AWAITING_REVIEW: ['start', 'submit'],
  IN_REVIEW: ['start', 'submit', 'begin-review'],
  DONE: ['start', 'submit', 'begin-review', 'approve'],
};

interface CardRow {
  readonly status: Status;
  readonly version: number;
  readonly position: number;
  readonly revisionRequested: boolean;
  readonly effectiveCompletedAt: Date | null;
  readonly outcomeChangeId: string | null;
}

async function cardRow(cardId: string): Promise<CardRow> {
  const [row] = await testDb().prisma.$queryRaw<CardRow[]>`
    SELECT status::text AS status, version::integer AS version, column_position AS position,
           revision_requested AS "revisionRequested",
           effective_completed_at AS "effectiveCompletedAt", outcome_change_id AS "outcomeChangeId"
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
  readonly reason: string | null;
  readonly base: number;
  readonly result: number;
  readonly window: number;
  readonly finality: string;
}

async function changesOf(cardId: string): Promise<ChangeRow[]> {
  return testDb().prisma.$queryRaw<ChangeRow[]>`
    SELECT id, change_type::text AS type, actor_user_id AS actor,
           from_status::text AS "fromStatus", to_status::text AS "toStatus", reason,
           base_card_version::integer AS base, resulting_card_version::integer AS result,
           extract(epoch FROM dispute_closes_at - persisted_at)::integer AS window,
           finality::text AS finality
      FROM card_changes WHERE card_id = ${cardId}::uuid ORDER BY sequence`;
}

async function boardRevision(boardId: string): Promise<number | undefined> {
  const [board] = await testDb().prisma.$queryRaw<{ revision: number }[]>`
    SELECT board_revision::integer AS revision FROM boards WHERE id = ${boardId}::uuid`;
  return board?.revision;
}

async function jobsOf(cardId: string): Promise<{ payload: unknown; status: string }[]> {
  return testDb().prisma.$queryRaw`
    SELECT payload, status::text AS status FROM jobs WHERE payload ->> 'cardId' = ${cardId}
     ORDER BY created_at`;
}

/** Everything a refused or unauthorized command must leave as it was. */
async function stateOf(s: Setup, cardId: string): Promise<unknown> {
  return {
    card: await cardRow(cardId),
    changes: await changesOf(cardId),
    revision: await boardRevision(s.boardId),
    jobs: (await jobsOf(cardId)).length,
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

async function positions(boardId: string): Promise<Record<string, string[]>> {
  const rows = await testDb().prisma.$queryRaw<{ id: string; status: string; position: number }[]>`
    SELECT id, status::text AS status, column_position AS position FROM cards
     WHERE board_id = ${boardId}::uuid ORDER BY status, column_position`;
  const columns: Record<string, string[]> = {};
  for (const row of rows) {
    const column = (columns[row.status] ??= []);
    // Dense: the position of each card is its index in the column.
    expect(row.position).toBe(column.length);
    column.push(row.id);
  }
  return columns;
}

describe('cancellation of an unfinished card (FR-32, AC-20)', () => {
  const UNFINISHED = ['TO_DO', 'IN_PROGRESS', 'AWAITING_REVIEW', 'IN_REVIEW'] as const;
  const CASES = UNFINISHED.flatMap((status) => [
    [status, 'not assigned'] as const,
    [status, 'assigned as assignee'] as const,
  ]);

  it.each(CASES)(
    'from %s, a Workspace Owner %s cancels with a reason that the change keeps',
    async (status, assignment) => {
      const s = await setup();
      const assigned = assignment === 'assigned as assignee';
      const cardId = await newCard(s, assigned ? s.owner.userId : s.assignee.userId);
      await walk(s, cardId, PATH_TO[status], assigned ? s.owner : s.assignee);
      const before = await cardRow(cardId);
      const revision = await boardRevision(s.boardId);
      const body = cancelBody(before.version);

      const result = expectResult(await cancel(s.owner.token, cardId, body));

      expect(result).toEqual({ cardId, version: before.version + 1 });
      const changes = await changesOf(cardId);
      const last = changes[changes.length - 1];
      expect(last).toMatchObject({
        type: 'CANCELLED',
        actor: s.owner.userId,
        fromStatus: status,
        toStatus: 'CANCELLED',
        reason: body.reason,
        base: before.version,
        result: before.version + 1,
        // The cancellation is disputable for seven days (FR-32): 168 h and the 60 s grace.
        window: 168 * 3600 + 60,
        finality: 'OPEN',
      });
      expect(await cardRow(cardId)).toEqual({
        status: 'CANCELLED',
        version: before.version + 1,
        position: 0,
        revisionRequested: false,
        effectiveCompletedAt: null,
        outcomeChangeId: last?.id,
      });
      expect(await boardRevision(s.boardId)).toBe((revision ?? 0) + 1);
      expect(await receiptOf(body.operationId)).toEqual({
        actorUserId: s.owner.userId,
        commandType: 'card.cancel',
        targetType: 'card',
        targetId: cardId,
        cardId,
        status: 'APPLIED',
        outcomeCode: 'OK',
        resultRef: { cardId, version: before.version + 1 },
      });
      const jobs = await jobsOf(cardId);
      expect(jobs[jobs.length - 1]).toEqual({
        payload: { changeId: last?.id, cardId },
        status: 'PENDING',
      });
    },
  );

  it.each([
    ['DONE', true],
    ['DONE', false],
    ['CANCELLED', true],
  ] as const)(
    'refuses to cancel a %s card (review required: %s) and stores it',
    async (status, review) => {
      const s = await setup(review);
      const cardId = await newCard(s);
      if (status === 'CANCELLED') {
        expectResult(await cancel(s.owner.token, cardId, cancelBody(0)));
      } else {
        await walk(s, cardId, review ? PATH_TO.DONE : ['start', 'complete']);
      }
      const before = await stateOf(s, cardId);
      const body = cancelBody((await cardRow(cardId)).version);
      expectError(await cancel(s.owner.token, cardId, body), 'CARD_TRANSITION_NOT_ALLOWED', 409);
      expect(await receiptOf(body.operationId)).toMatchObject({
        status: 'REJECTED',
        outcomeCode: 'CARD_TRANSITION_NOT_ALLOWED',
        resultRef: null,
      });
      expect(await stateOf(s, cardId)).toEqual(before);
    },
  );

  it('cancels a card under revision and clears the revision indicator', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(s, cardId, [...PATH_TO.IN_REVIEW, 'request-revision']);
    expect(await cardRow(cardId)).toMatchObject({ status: 'IN_PROGRESS', revisionRequested: true });
    expectResult(await cancel(s.owner.token, cardId, cancelBody(4)));
    expect(await cardRow(cardId)).toMatchObject({ status: 'CANCELLED', revisionRequested: false });
  });

  it('puts the card at the end of the Cancelled column and closes the gap it left', async () => {
    const s = await setup();
    const first = await newCard(s);
    const second = await newCard(s);
    const third = await newCard(s);
    expectResult(await cancel(s.owner.token, first, cancelBody(0)));
    expect(await positions(s.boardId)).toEqual({ TO_DO: [second, third], CANCELLED: [first] });
    expectResult(await cancel(s.owner.token, third, cancelBody(0)));
    expect(await positions(s.boardId)).toEqual({ TO_DO: [second], CANCELLED: [first, third] });
  });

  it.each([undefined, '', ' ', ' \n\t ', '\u0085', null])(
    'refuses the reason %p with 400 on body.reason, stores nothing and changes nothing',
    async (reason) => {
      const s = await setup();
      const cardId = await newCard(s);
      const before = await stateOf(s, cardId);
      const body = cancelBody(0, { reason });
      expectFields(await cancel(s.owner.token, cardId, body), ['body.reason']);
      expect(await receiptOf(body.operationId)).toBeUndefined();
      expect(await stateOf(s, cardId)).toEqual(before);
    },
  );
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
    const before = await stateOf(s, cardId);
    const body = cancelBody(0);
    const response = await cancel(caller.token, cardId, body);
    if (code === 'OK') {
      expectResult(response);
      expect((await cardRow(cardId)).status).toBe('CANCELLED');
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

  it('refuses the assignee and the reviewer who are not owners, and stores it', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(s, cardId, ['start']);
    const before = await stateOf(s, cardId);
    for (const caller of [s.assignee, s.reviewer]) {
      const body = cancelBody(1);
      expectError(await cancel(caller.token, cardId, body), 'FORBIDDEN', 403);
      expect(await receiptOf(body.operationId)).toMatchObject({ outcomeCode: 'FORBIDDEN' });
    }
    expect(await stateOf(s, cardId)).toEqual(before);
  });
});

interface Recordable {
  revision: number;
  changes: { finality: string }[];
}

/**
 * The state after a conflict was recorded: the card as it was, the board's revision advanced once
 * (an open case is summary-visible) and the newest change, the one it conflicted with, under case.
 */
function afterRecorded(before: Recordable): Recordable {
  return {
    ...before,
    revision: before.revision + 1,
    changes: before.changes.map((change, index, all) =>
      index === all.length - 1 ? { ...change, finality: 'UNDER_CASE' } : change,
    ),
  };
}

// An overlap with a change that can still be disputed is recorded, not refreshed (step 4).
describe('a cancellation based on an older version (System Design §4.8.2)', () => {
  it('records a cancellation based before a status change as an objection, and stores it', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(s, cardId, ['start']);
    const before = (await stateOf(s, cardId)) as Recordable;
    const body = cancelBody(0);
    expectRecorded(await cancel(s.owner.token, cardId, body));
    expect(await receiptOf(body.operationId)).toMatchObject({
      status: 'DISPUTE_RECORDED',
      outcomeCode: 'DISPUTE_RECORDED',
    });
    expect(await stateOf(s, cardId)).toEqual(afterRecorded(before));
  });

  it('applies after a metadata edit since its base: the edit wrote no status', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    expectResult(
      await as(s.owner.token)
        .patch(`/cards/${cardId}`)
        .send(
          await withContext(s.owner.token, cardId, {
            operationId: uuidv7(),
            expectedVersion: 0,
            priority: 'HIGH',
          }),
        ),
    );
    expectResult(await cancel(s.owner.token, cardId, cancelBody(0)));
    expect((await changesOf(cardId)).at(-1)).toMatchObject({
      type: 'CANCELLED',
      base: 0,
      result: 2,
    });
  });

  it('refreshes an expected version the card never had', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    expectError(await cancel(s.owner.token, cardId, cancelBody(1)), 'STALE_REFRESH', 409);
    expect((await cardRow(cardId)).status).toBe('TO_DO');
  });

  it('checks the authority before the version: a stale member gets 403', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    expectError(await cancel(s.assignee.token, cardId, cancelBody(9)), 'FORBIDDEN', 403);
  });

  // Valid at its base (in progress) and invalid now (done) only because of the completion: a
  // conflict with it, recorded as an objection, not the refusal of a finished card (§4.8.2).
  it('records a cancellation based before the card was completed', async () => {
    const s = await setup(false);
    const cardId = await newCard(s);
    await walk(s, cardId, ['start', 'complete']);
    const before = (await stateOf(s, cardId)) as Recordable;
    const body = cancelBody(1);
    expectRecorded(await cancel(s.owner.token, cardId, body));
    expect(await receiptOf(body.operationId)).toMatchObject({ status: 'DISPUTE_RECORDED' });
    expect(await stateOf(s, cardId)).toEqual(afterRecorded(before));
  });
});

describe('the board and the workspace', () => {
  const archive = (s: Setup) =>
    fixtureClient().query(
      `UPDATE boards SET status = 'ARCHIVED', archived_at = now(), archived_by_user_id = $2
        WHERE id = $1`,
      [s.boardId, s.owner.userId],
    );

  it('refuses an archived board with BOARD_ARCHIVED, owners included, and stores it', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await archive(s);
    const before = await stateOf(s, cardId);
    const body = cancelBody(0);
    expectError(await cancel(s.owner.token, cardId, body), 'BOARD_ARCHIVED', 409);
    expect(await receiptOf(body.operationId)).toMatchObject({ outcomeCode: 'BOARD_ARCHIVED' });
    expect(await stateOf(s, cardId)).toEqual(before);
    // The authority before the board, the board before the version.
    expectError(await cancel(s.assignee.token, cardId, cancelBody(0)), 'FORBIDDEN', 403);
    expectError(await cancel(s.owner.token, cardId, cancelBody(7)), 'BOARD_ARCHIVED', 409);
  });

  // No route returns a workspace to pending; the check guards the command all the same.
  it('refuses a card of a pending workspace with WORKSPACE_NOT_ACTIVE, before the board', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await archive(s);
    await fixtureClient().query(
      `UPDATE workspaces SET status = 'PENDING_ACTIVATION', activated_at = NULL WHERE id = $1`,
      [s.workspaceId],
    );
    const body = cancelBody(0);
    expectError(await cancel(s.owner.token, cardId, body), 'WORKSPACE_NOT_ACTIVE', 409);
    expect(await receiptOf(body.operationId)).toMatchObject({
      outcomeCode: 'WORKSPACE_NOT_ACTIVE',
    });
  });
});

describe('the operation ID and the route', () => {
  it('answers a duplicate with the stored outcome and records nothing more', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const body = cancelBody(0);
    const first = expectResult(await cancel(s.owner.token, cardId, body));
    const after = await stateOf(s, cardId);
    expect(expectResult(await cancel(s.owner.token, cardId, body))).toEqual(first);
    expect(await stateOf(s, cardId)).toEqual(after);
    expectError(
      await cancel(s.owner.token, cardId, { ...body, reason: 'Another reason' }),
      'OPERATION_ID_REUSED',
      409,
    );
  });

  it('answers an unknown card with 404, no session with 401, an unverified account with 403, and stores nothing', async () => {
    const s = await setup();
    const body = cancelBody(0);
    expectError(await cancel(s.owner.token, uuidv7(), body), 'NOT_FOUND', 404);
    const cardId = await newCard(s);
    expectError(await api().post(`/cards/${cardId}/cancel`).send(body), 'UNAUTHENTICATED', 401);
    const unverified = await account();
    expectError(await cancel(unverified.token, cardId, body), 'EMAIL_NOT_VERIFIED', 403);
    expect(await receiptOf(body.operationId)).toBeUndefined();
  });

  it('follows its row of the path table', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const locks: PathLock[] = [];
    useTransactionHooks({
      beforeLock: ({ label, level, table, mode }) => {
        if (label === 'card.cancel') locks.push({ level, table, mode });
      },
    });
    const before = await boardRevision(s.boardId);
    expectResult(await cancel(s.owner.token, cardId, cancelBody(0)));
    expect(locks).toEqual(CARD_PATHS['card.cancel'].locks);
    expect((await boardRevision(s.boardId)) ?? 0).toBe(
      (before ?? 0) + (CARD_PATHS['card.cancel'].advancesBoardRevision ? 1 : 0),
    );
  });

  it('counts against card.write: a full limiter answers 429 and stores nothing', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    // The owner spent one request on the card's creation.
    for (let count = 0; count < 599; count += 1) {
      rateLimiter().consume('card.write', s.owner.userId, 600, 3600);
    }
    const body = cancelBody(0);
    expectLimited(await cancel(s.owner.token, cardId, body), 3600);
    expect(await receiptOf(body.operationId)).toBeUndefined();
  });
});

it('logs IDs and codes only, and stores no reason in a receipt or a job', async () => {
  const s = await setup();
  const cardId = await newCard(s);
  const mark = logMark();
  const applied = cancelBody(0);
  expectResult(await cancel(s.owner.token, cardId, applied));
  const refused = cancelBody(1);
  expectError(await cancel(s.owner.token, cardId, refused), 'CARD_TRANSITION_NOT_ALLOWED', 409);
  const lines = logged('card.command', mark);
  expect(lines).toMatchObject([
    {
      level: INFO,
      command: 'card.cancel',
      status: 'APPLIED',
      code: 'OK',
      cardId,
      operationId: applied.operationId,
      userId: s.owner.userId,
    },
    { level: WARN, status: 'REJECTED', code: 'CARD_TRANSITION_NOT_ALLOWED', cardId },
  ]);
  for (const line of lines) expect(JSON.stringify(line)).not.toContain(String(applied.reason));
  const [texts] = await testDb().prisma.$queryRaw<{ found: number }[]>`
    SELECT count(*)::integer AS found FROM jobs j, operation_receipts r
     WHERE j.payload::text LIKE ${`%${String(applied.reason)}%`}
        OR r.result_ref::text LIKE ${`%${String(applied.reason)}%`}`;
  expect(texts?.found).toBe(0);
  expectNoSecretLogged();
});
