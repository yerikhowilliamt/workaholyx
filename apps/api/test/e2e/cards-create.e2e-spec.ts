// Card creation through HTTP on real PostgreSQL: `POST /boards/:boardId/cards` (FR-11, FR-14,
// System Design §4.3, §4.8). Only an effective Workspace Owner creates a card (the matrix of the
// card routes); the assignment rules of FR-12, FR-14 and FR-17 are refused with
// ASSIGNMENT_INVALID and its field; every refusal decided under the locks is stored as the
// operation's REJECTED outcome, while a caller who cannot read the board gets 404 or 403 and
// nothing is stored. A created card has its CREATED change with a provisional dispute window
// anchor (System Design §4.8.1) and its anchor job, all in one transaction with the receipt.
import { randomFillSync } from 'node:crypto';
import {
  type CardCommandResult,
  cardCommandResultSchema,
  createCardRequestSchema,
  errorEnvelopeSchema,
  successEnvelopeSchema,
} from '@workaholyx/contracts';
import type { Response } from 'supertest';
import { createUuidV7Generator, uuidv7 } from '../../src/common/ids/uuidv7';
import { CARD_WRITE_LIMIT } from '../../src/modules/cards/cards.controller';
import { waitUntilBlocked } from '../support/barrier';
import { CARD_PATHS, type CardPath, type PathLock } from '../support/card-paths';
import { insertBoard, insertCard, insertWorkspaceMembership } from '../support/fixtures';
import {
  account,
  api,
  as,
  expectError,
  expectFields,
  expectLimited,
  expectNoSecretLogged,
  fixtureClient,
  INFO,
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
  useTransactionHooks,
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

/** Every field of a `card.command` line: IDs, the stored status and a code. */
const LOG_FIELDS = [
  'boardId',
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
  /** An effective Workspace Owner who is an eligible reviewer, so may be both assignee and reviewer. */
  readonly owner: WorkspaceActor;
}

const makeEligible = async (actor: WorkspaceActor): Promise<void> => {
  await fixtureClient().query(
    'UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1',
    [actor.workspaceEpisodeId],
  );
};

function boardIn(
  workspaceId: string,
  userId: string,
  status: 'ACTIVE' | 'ARCHIVED' = 'ACTIVE',
): Promise<string> {
  return insertBoard(fixtureClient(), {
    workspaceId,
    createdByUserId: userId,
    name: uniqueBoardName(),
    status,
    archivedAt: status === 'ARCHIVED' ? new Date() : null,
    archivedByUserId: status === 'ARCHIVED' ? userId : null,
  });
}

/** An ACTIVE board of a review-required ACTIVE workspace (fixtures). */
async function setup(): Promise<Setup> {
  const { organizationId, workspaceId, owner } = await ownedWorkspace();
  await makeEligible(owner);
  return { organizationId, workspaceId, owner, boardId: await boardIn(workspaceId, owner.userId) };
}

const actorIn = (s: Setup, state: WorkspaceActorState) =>
  workspaceActorIn(s.workspaceId, s.organizationId, state);

interface Episode {
  readonly role: 'OWNER' | 'MEMBER';
  readonly reviewerEligible: boolean;
  readonly status: 'ACTIVE' | 'ENDED';
}

const ENDED_AT = new Date('2026-11-15T00:00:00.000Z');

/**
 * A user whose workspace episodes are `episodes`, oldest first, under one ACTIVE organization
 * episode of `organizationRole`: the assignment rules read the current episode only.
 */
async function userWithEpisodes(
  s: Setup,
  organizationRole: 'organization owner' | 'organization member',
  episodes: readonly Episode[],
): Promise<string> {
  const user = await actorIn(s, organizationRole);
  for (const episode of episodes) {
    await insertWorkspaceMembership(fixtureClient(), {
      workspaceId: s.workspaceId,
      organizationId: s.organizationId,
      userId: user.userId,
      organizationMembershipId: user.episodeId ?? undefined,
      ...episode,
      endReason: episode.status === 'ENDED' ? 'REMOVED' : null,
      endedAt: episode.status === 'ENDED' ? ENDED_AT : null,
    });
  }
  return user.userId;
}

const noReview = async (workspaceId: string): Promise<void> => {
  await fixtureClient().query('UPDATE workspaces SET review_required = false WHERE id = $1', [
    workspaceId,
  ]);
};

/** A create body with a new operation ID and a title recorded as a value no log line may hold. */
const body = (fields: Record<string, unknown>): Record<string, unknown> => ({
  operationId: uuidv7(),
  title: recordSecret(`Card ${uuidv7()}`),
  ...fields,
});

const create = (token: string, boardId: string, payload: object) =>
  as(token).post(`/boards/${boardId}/cards`).send(payload);

function expectCreated(response: Response): CardCommandResult {
  expect(response.status).toBe(200);
  const parsed = resultEnvelope.parse(response.body);
  expect(parsed).toMatchObject({ errors: null, code: 'OK', status: 200 });
  return parsed.data;
}

function expectRefused(response: Response, code: 'ASSIGNMENT_INVALID', field: string): void {
  expectError(response, code, 409);
  expect(errorEnvelopeSchema.parse(response.body).errors.map((item) => item.field)).toEqual([
    field,
  ]);
}

/** What a refused or unauthorized command must leave untouched. */
async function boardState(boardId: string): Promise<unknown> {
  const [row] = await testDb().prisma.$queryRaw<unknown[]>`
    SELECT b.board_revision::int AS revision, w.first_card_created_at AS "firstCard",
           (SELECT count(*)::int FROM cards c WHERE c.board_id = b.id) AS cards,
           (SELECT count(*)::int FROM card_changes ch JOIN cards c ON c.id = ch.card_id
             WHERE c.board_id = b.id) AS changes,
           (SELECT count(*)::int FROM jobs j WHERE j.type = 'VERIFY_CHANGE_ANCHOR'
               AND j.payload ->> 'cardId' IN (SELECT id::text FROM cards c WHERE c.board_id = b.id))
             AS jobs
      FROM boards b JOIN workspaces w ON w.id = b.workspace_id
     WHERE b.id = ${boardId}::uuid`;
  return row;
}

interface Assignment {
  readonly assigneeUserId: string;
  readonly reviewerUserId?: string;
}

interface ReceiptRow {
  readonly actorUserId: string;
  readonly commandType: string;
  readonly targetType: string;
  readonly targetId: string;
  readonly cardId: string;
  readonly status: string;
  readonly outcomeCode: string;
  readonly resultRef: unknown;
}

async function receiptOf(operationId: unknown): Promise<ReceiptRow | undefined> {
  const [row] = await testDb().prisma.$queryRaw<ReceiptRow[]>`
    SELECT actor_user_id AS "actorUserId", command_type AS "commandType",
           target_type AS "targetType", target_id AS "targetId", card_id AS "cardId",
           status::text AS status, outcome_code AS "outcomeCode", result_ref AS "resultRef"
      FROM operation_receipts WHERE id = ${String(operationId)}::uuid`;
  return row;
}

async function revisionOf(boardId: string): Promise<number> {
  const [row] = await testDb().prisma.$queryRaw<{ revision: number }[]>`
    SELECT board_revision::int AS revision FROM boards WHERE id = ${boardId}::uuid`;
  return row?.revision ?? -1;
}

async function positionsOf(boardId: string): Promise<Record<string, number>> {
  const rows = await testDb().prisma.$queryRaw<{ id: string; position: number }[]>`
    SELECT id, column_position AS position FROM cards
     WHERE board_id = ${boardId}::uuid AND status = 'TO_DO'`;
  return Object.fromEntries(rows.map((row) => [row.id, row.position]));
}

describe('POST /boards/:boardId/cards', () => {
  it('creates the card, its CREATED change, the INITIAL assignments, the anchor job and the receipt in one transaction', async () => {
    const s = await setup();
    const member = await actorIn(s, 'workspace member');
    const description = recordSecret(`Outcome ${uuidv7()}`);
    const payload = body({
      assigneeUserId: member.userId,
      reviewerUserId: s.owner.userId,
      description,
    });
    const mark = logMark();
    const result = expectCreated(await create(s.owner.token, s.boardId, payload));
    expect(result.version).toBe(0);
    const { cardId } = result;

    const [card] = await testDb().prisma.$queryRaw<Record<string, unknown>[]>`
      SELECT board_id AS "boardId", workspace_id AS "workspaceId", title, description,
             status::text AS status, priority::text AS priority, due_at AS "dueAt",
             assignee_user_id AS "assigneeUserId", reviewer_user_id AS "reviewerUserId",
             revision_requested AS "revisionRequested", column_position AS "columnPosition",
             version::int AS version, first_started_at AS "firstStartedAt",
             effective_completed_at AS "effectiveCompletedAt",
             outcome_change_id AS "outcomeChangeId", created_by_user_id AS "createdByUserId"
        FROM cards WHERE id = ${cardId}::uuid`;
    expect(card).toEqual({
      boardId: s.boardId,
      workspaceId: s.workspaceId,
      title: payload.title,
      description,
      status: 'TO_DO',
      priority: 'NORMAL',
      dueAt: null,
      assigneeUserId: member.userId,
      reviewerUserId: s.owner.userId,
      revisionRequested: false,
      columnPosition: 0,
      version: 0,
      firstStartedAt: null,
      effectiveCompletedAt: null,
      outcomeChangeId: null,
      createdByUserId: s.owner.userId,
    });

    // Compared in the database, so the microseconds a JavaScript Date drops still count.
    const changes = await testDb().prisma.$queryRaw<Record<string, unknown>[]>`
      SELECT ch.id, ch.sequence::int AS sequence, ch.change_type::text AS "changeType",
             ch.actor_user_id AS "actorUserId", ch.from_status AS "fromStatus",
             ch.to_status AS "toStatus", ch.work_summary AS "workSummary", ch.reason,
             ch.base_card_version::int AS base, ch.resulting_card_version::int AS resulting,
             ch.finality::text AS finality, ch.anchor_verified AS "anchorVerified",
             ch.dispute_closes_at - ch.persisted_at = interval '168 hours 60 seconds' AS "window",
             ch.persisted_at > c.created_at AS "anchoredLater"
        FROM card_changes ch JOIN cards c ON c.id = ch.card_id
       WHERE ch.card_id = ${cardId}::uuid`;
    expect(changes).toEqual([
      {
        id: expect.any(String) as string,
        sequence: 1,
        changeType: 'CREATED',
        actorUserId: s.owner.userId,
        fromStatus: null,
        toStatus: null,
        workSummary: null,
        reason: null,
        base: 0,
        resulting: 0,
        finality: 'OPEN',
        anchorVerified: false,
        window: true,
        anchoredLater: true,
      },
    ]);
    const changeId = changes[0]?.id as string;

    const assignments = await testDb().prisma.$queryRaw<unknown[]>`
      SELECT role::text AS role, previous_user_id AS previous, new_user_id AS "next",
             reason::text AS reason, during_case_id AS "duringCase"
        FROM card_assignment_changes WHERE change_id = ${changeId}::uuid ORDER BY role`;
    expect(assignments).toEqual([
      {
        role: 'ASSIGNEE',
        previous: null,
        next: member.userId,
        reason: 'INITIAL',
        duringCase: null,
      },
      {
        role: 'REVIEWER',
        previous: null,
        next: s.owner.userId,
        reason: 'INITIAL',
        duringCase: null,
      },
    ]);

    const jobs = await testDb().prisma.$queryRaw<unknown[]>`
      SELECT type::text AS type, status::text AS status, payload,
             idempotency_key AS "idempotencyKey", max_attempts AS "maxAttempts", attempts
        FROM jobs WHERE payload ->> 'cardId' = ${cardId}`;
    expect(jobs).toEqual([
      {
        type: 'VERIFY_CHANGE_ANCHOR',
        status: 'PENDING',
        payload: { changeId, cardId },
        idempotencyKey: `VERIFY_CHANGE_ANCHOR:${changeId}`,
        maxAttempts: 8,
        attempts: 0,
      },
    ]);

    expect(await revisionOf(s.boardId)).toBe(1);
    expect(await receiptOf(payload.operationId)).toEqual({
      actorUserId: s.owner.userId,
      commandType: 'card.create',
      targetType: 'board',
      targetId: s.boardId,
      cardId,
      status: 'APPLIED',
      outcomeCode: 'OK',
      resultRef: { cardId, version: 0 },
    });

    const lines = logged('card.command', mark);
    expect(lines).toMatchObject([
      {
        level: INFO,
        command: 'card.create',
        status: 'APPLIED',
        code: 'OK',
        userId: s.owner.userId,
        operationId: payload.operationId,
        boardId: s.boardId,
        cardId,
      },
    ]);
    expect(Object.keys(lines[0] ?? {}).sort()).toEqual(LOG_FIELDS);
  });

  // System Design §4.8.1: the anchor is the last statement before COMMIT. PostgreSQL records, in
  // each row version, the transaction (xmin) and the statement (cmin) that wrote it.
  it('anchors the CREATED change in the last statement of the transaction, after the receipt is completed', async () => {
    const s = await setup();
    const payload = body({ assigneeUserId: s.owner.userId, reviewerUserId: s.owner.userId });
    const { cardId } = expectCreated(await create(s.owner.token, s.boardId, payload));
    const rows = await testDb().prisma.$queryRaw<{ name: string; tx: string; statement: number }[]>`
      SELECT 'change' AS name, xmin::text AS tx, cmin::text::int AS statement
        FROM card_changes WHERE card_id = ${cardId}::uuid
      UNION ALL SELECT 'receipt', xmin::text, cmin::text::int
        FROM operation_receipts WHERE id = ${String(payload.operationId)}::uuid
      UNION ALL SELECT 'card', xmin::text, cmin::text::int FROM cards WHERE id = ${cardId}::uuid
      UNION ALL SELECT 'job', xmin::text, cmin::text::int
        FROM jobs WHERE payload ->> 'cardId' = ${cardId}
      UNION ALL SELECT 'assignment', a.xmin::text, a.cmin::text::int
        FROM card_assignment_changes a JOIN card_changes ch ON ch.id = a.change_id
       WHERE ch.card_id = ${cardId}::uuid
      UNION ALL SELECT 'board', xmin::text, cmin::text::int FROM boards WHERE id = ${s.boardId}::uuid
      UNION ALL SELECT 'workspace', xmin::text, cmin::text::int
        FROM workspaces WHERE id = ${s.workspaceId}::uuid`;
    expect(rows.map((row) => row.name).sort()).toEqual(
      ['assignment', 'assignment', 'board', 'card', 'change', 'job', 'receipt', 'workspace'].sort(),
    );
    expect(new Set(rows.map((row) => row.tx)).size).toBe(1);
    const anchor = rows.find((row) => row.name === 'change')?.statement ?? -1;
    for (const row of rows.filter((other) => other.name !== 'change')) {
      expect({ name: row.name, before: row.statement < anchor }).toEqual({
        name: row.name,
        before: true,
      });
    }
  });

  it('puts each new card at the end of To Do, after the cards of that column only', async () => {
    const s = await setup();
    await insertCard(fixtureClient(), {
      boardId: s.boardId,
      status: 'IN_PROGRESS',
      columnPosition: 4,
      assigneeUserId: s.owner.userId,
    });
    const both = { assigneeUserId: s.owner.userId, reviewerUserId: s.owner.userId };
    const first = expectCreated(await create(s.owner.token, s.boardId, body(both)));
    const second = expectCreated(await create(s.owner.token, s.boardId, body(both)));
    expect(await positionsOf(s.boardId)).toEqual({ [first.cardId]: 0, [second.cardId]: 1 });
    expect(await revisionOf(s.boardId)).toBe(2);
  });

  it('stores the priority and the due instant in UTC, and a blank description as null', async () => {
    const s = await setup();
    const payload = body({
      assigneeUserId: s.owner.userId,
      reviewerUserId: s.owner.userId,
      dueAt: '2026-12-24T17:00:00+07:00',
      priority: 'HIGH',
      description: '   ',
    });
    const { cardId } = expectCreated(await create(s.owner.token, s.boardId, payload));
    const [row] = await testDb().prisma.$queryRaw<unknown[]>`
      SELECT priority::text AS priority, due_at = '2026-12-24T10:00:00Z'::timestamptz AS "dueUtc",
             description
        FROM cards WHERE id = ${cardId}::uuid`;
    expect(row).toEqual({ priority: 'HIGH', dueUtc: true, description: null });
  });

  it('creates a card without a reviewer where review is not required, with one INITIAL row', async () => {
    const s = await setup();
    await noReview(s.workspaceId);
    const payload = body({ assigneeUserId: s.owner.userId });
    const { cardId } = expectCreated(await create(s.owner.token, s.boardId, payload));
    const rows = await testDb().prisma.$queryRaw<unknown[]>`
      SELECT a.role::text AS role, c.reviewer_user_id AS reviewer
        FROM card_assignment_changes a JOIN card_changes ch ON ch.id = a.change_id
        JOIN cards c ON c.id = ch.card_id
       WHERE ch.card_id = ${cardId}::uuid`;
    expect(rows).toEqual([{ role: 'ASSIGNEE', reviewer: null }]);
  });

  it('accepts an eligible ordinary member as reviewer of another member (FR-12)', async () => {
    const s = await setup();
    const [assignee, reviewer] = [
      await actorIn(s, 'workspace member'),
      await actorIn(s, 'workspace member'),
    ];
    await makeEligible(reviewer);
    const payload = body({ assigneeUserId: assignee.userId, reviewerUserId: reviewer.userId });
    expectCreated(await create(s.owner.token, s.boardId, payload));
  });

  it('marks the first card of the workspace once; a later card keeps the marker (FR-11)', async () => {
    const s = await setup();
    const marker = async () => {
      const [row] = await testDb().prisma.$queryRaw<{ at: string | null }[]>`
        SELECT first_card_created_at::text AS at FROM workspaces WHERE id = ${s.workspaceId}::uuid`;
      return row?.at;
    };
    expect(await marker()).toBeNull();
    const both = { assigneeUserId: s.owner.userId, reviewerUserId: s.owner.userId };
    expectCreated(await create(s.owner.token, s.boardId, body(both)));
    const first = await marker();
    expect(first).not.toBeNull();
    const otherBoard = await boardIn(s.workspaceId, s.owner.userId);
    expectCreated(await create(s.owner.token, otherBoard, body(both)));
    expect(await marker()).toBe(first);
  });

  // The matrix of the card routes, row "Create a card". A caller who cannot read the board is
  // answered before the receipt; a reader without the authority gets a stored refusal.
  const CREATE: Record<WorkspaceActorState, [number, string, boolean]> = {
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

  it.each(WORKSPACE_ACTOR_STATES)(
    'answers a caller who is %s as the matrix says',
    async (state) => {
      const s = await setup();
      const caller = await actorIn(s, state);
      const before = await boardState(s.boardId);
      const payload = body({ assigneeUserId: s.owner.userId, reviewerUserId: s.owner.userId });
      const response = await create(caller.token, s.boardId, payload);
      const [status, code, stored] = CREATE[state];
      const receipt = await receiptOf(payload.operationId);
      if (code === 'OK') {
        expectCreated(response);
        expect(receipt?.status).toBe('APPLIED');
        return;
      }
      expectError(response, code as 'NOT_FOUND' | 'FORBIDDEN', status);
      expect(await boardState(s.boardId)).toEqual(before);
      if (stored) {
        expect(receipt).toMatchObject({ status: 'REJECTED', outcomeCode: code, resultRef: null });
        // A duplicate answers the stored refusal.
        expectError(await create(caller.token, s.boardId, payload), 'FORBIDDEN', 403);
      } else {
        expect(receipt).toBeUndefined();
      }
    },
  );

  const RULES: [string, string, (s: Setup) => Promise<Assignment>][] = [
    [
      'an assignee with no episode',
      'body.assigneeUserId',
      async (s) => ({
        assigneeUserId: (await actorIn(s, 'none')).userId,
        reviewerUserId: s.owner.userId,
      }),
    ],
    [
      'an Organization Owner without a workspace episode as assignee',
      'body.assigneeUserId',
      async (s) => ({
        assigneeUserId: (await actorIn(s, 'organization owner')).userId,
        reviewerUserId: s.owner.userId,
      }),
    ],
    [
      'an assignee deactivated in the workspace',
      'body.assigneeUserId',
      async (s) => ({
        assigneeUserId: (await actorIn(s, 'deactivated in workspace')).userId,
        reviewerUserId: s.owner.userId,
      }),
    ],
    [
      'an assignee deactivated in the organization',
      'body.assigneeUserId',
      async (s) => ({
        assigneeUserId: (await actorIn(s, 'deactivated in organization')).userId,
        reviewerUserId: s.owner.userId,
      }),
    ],
    [
      'an assignee whose workspace episode ended',
      'body.assigneeUserId',
      async (s) => ({
        assigneeUserId: (await actorIn(s, 'ended in workspace')).userId,
        reviewerUserId: s.owner.userId,
      }),
    ],
    [
      'an assignee who owns another workspace only',
      'body.assigneeUserId',
      async (s) => ({
        assigneeUserId: (await actorIn(s, 'other workspace owner')).userId,
        reviewerUserId: s.owner.userId,
      }),
    ],
    [
      'no reviewer where review is required',
      'body.reviewerUserId',
      (s) => Promise.resolve({ assigneeUserId: s.owner.userId }),
    ],
    [
      'a reviewer where review is not required',
      'body.reviewerUserId',
      async (s) => {
        await noReview(s.workspaceId);
        return { assigneeUserId: s.owner.userId, reviewerUserId: s.owner.userId };
      },
    ],
    [
      'a reviewer who is not an eligible reviewer',
      'body.reviewerUserId',
      async (s) => ({
        assigneeUserId: s.owner.userId,
        reviewerUserId: (await actorIn(s, 'workspace member')).userId,
      }),
    ],
    [
      'an eligible reviewer deactivated in the workspace',
      'body.reviewerUserId',
      async (s) => {
        const reviewer = await actorIn(s, 'deactivated in workspace');
        await makeEligible(reviewer);
        return { assigneeUserId: s.owner.userId, reviewerUserId: reviewer.userId };
      },
    ],
    [
      'an eligible reviewer deactivated in the organization',
      'body.reviewerUserId',
      async (s) => {
        const reviewer = await actorIn(s, 'deactivated in organization');
        await makeEligible(reviewer);
        return { assigneeUserId: s.owner.userId, reviewerUserId: reviewer.userId };
      },
    ],
    [
      'a reviewer with no episode',
      'body.reviewerUserId',
      async (s) => ({
        assigneeUserId: s.owner.userId,
        reviewerUserId: (await actorIn(s, 'none')).userId,
      }),
    ],
    [
      'an eligible ordinary member as both assignee and reviewer (FR-17)',
      'body.reviewerUserId',
      async (s) => {
        const member = await actorIn(s, 'workspace member');
        await makeEligible(member);
        return { assigneeUserId: member.userId, reviewerUserId: member.userId };
      },
    ],
    [
      'an Organization Owner who is an eligible MEMBER of the workspace as both (FR-17)',
      'body.reviewerUserId',
      async (s) => {
        const user = await userWithEpisodes(s, 'organization owner', [
          { role: 'MEMBER', reviewerEligible: true, status: 'ACTIVE' },
        ]);
        return { assigneeUserId: user, reviewerUserId: user };
      },
    ],
    [
      'a former owner who returned as an eligible MEMBER as both (FR-12)',
      'body.reviewerUserId',
      async (s) => {
        const user = await userWithEpisodes(s, 'organization member', [
          { role: 'OWNER', reviewerEligible: true, status: 'ENDED' },
          { role: 'MEMBER', reviewerEligible: true, status: 'ACTIVE' },
        ]);
        return { assigneeUserId: user, reviewerUserId: user };
      },
    ],
    [
      'a reviewer whose earlier episode was eligible and whose current one is not (FR-12)',
      'body.reviewerUserId',
      async (s) => ({
        assigneeUserId: s.owner.userId,
        reviewerUserId: await userWithEpisodes(s, 'organization member', [
          { role: 'MEMBER', reviewerEligible: true, status: 'ENDED' },
          { role: 'MEMBER', reviewerEligible: false, status: 'ACTIVE' },
        ]),
      }),
    ],
    [
      'an owner who is not an eligible reviewer',
      'body.reviewerUserId',
      async (s) => ({
        assigneeUserId: s.owner.userId,
        reviewerUserId: (await actorIn(s, 'workspace owner')).userId,
      }),
    ],
  ];

  it.each(RULES)(
    'refuses %s with ASSIGNMENT_INVALID on its field, stores the refusal and creates nothing',
    async (_case, field, assignment) => {
      const s = await setup();
      const payload = body({ ...(await assignment(s)) });
      const before = await boardState(s.boardId);
      expectRefused(await create(s.owner.token, s.boardId, payload), 'ASSIGNMENT_INVALID', field);
      expect(await boardState(s.boardId)).toEqual(before);
      expect(await receiptOf(payload.operationId)).toMatchObject({
        status: 'REJECTED',
        outcomeCode: 'ASSIGNMENT_INVALID',
        resultRef: { field },
      });
      // A duplicate answers the same envelope, field included.
      expectRefused(await create(s.owner.token, s.boardId, payload), 'ASSIGNMENT_INVALID', field);
    },
  );

  it('answers a duplicate of a stored refusal with the same envelope after its cause is gone', async () => {
    const s = await setup();
    const reviewer = await actorIn(s, 'workspace member');
    const payload = body({ assigneeUserId: s.owner.userId, reviewerUserId: reviewer.userId });
    const first = await create(s.owner.token, s.boardId, payload);
    expectRefused(first, 'ASSIGNMENT_INVALID', 'body.reviewerUserId');
    await makeEligible(reviewer);
    const again = await create(s.owner.token, s.boardId, payload);
    expect(again.status).toBe(409);
    expect(again.body).toEqual(first.body);
    expect(await boardState(s.boardId)).toMatchObject({ cards: 0 });
    expectCreated(await create(s.owner.token, s.boardId, { ...payload, operationId: uuidv7() }));
  });

  it('accepts the user IDs in upper case and stores them in lower case', async () => {
    const s = await setup();
    const member = await actorIn(s, 'workspace member');
    const payload = body({
      assigneeUserId: member.userId.toUpperCase(),
      reviewerUserId: s.owner.userId.toUpperCase(),
    });
    const { cardId } = expectCreated(await create(s.owner.token, s.boardId, payload));
    const [card] = await testDb().prisma.$queryRaw<unknown[]>`
      SELECT assignee_user_id AS assignee, reviewer_user_id AS reviewer
        FROM cards WHERE id = ${cardId}::uuid`;
    expect(card).toEqual({ assignee: member.userId, reviewer: s.owner.userId });
  });

  it.each([
    '0000-01-01T00:00:00Z',
    '2027-03-01T08:30:00+16:00',
    '0000-12-31T23:00:00-01:00',
    '9999-12-31T23:59:59.9999999Z',
  ])(
    'answers the due instant %s, which PostgreSQL cannot store or an answer cannot write, with 400 and its field path',
    async (dueAt) => {
      const s = await setup();
      const payload = body({
        assigneeUserId: s.owner.userId,
        reviewerUserId: s.owner.userId,
        dueAt,
      });
      const before = await boardState(s.boardId);
      expectFields(await create(s.owner.token, s.boardId, payload), ['body.dueAt']);
      expect(await receiptOf(payload.operationId)).toBeUndefined();
      expect(await boardState(s.boardId)).toEqual(before);
    },
  );

  // A grid over the edges of the written year, the fraction and the offset: every text the schema
  // accepts, PostgreSQL stores, and reads back as the same millisecond instant in a year an answer
  // can write.
  it('accepts only due instants PostgreSQL stores and reads back unchanged', async () => {
    const fractions = ['', '.9', '.999', '.9999', '.9999999', `.${'9'.repeat(124)}`];
    const offsets = ['Z', '+00:00', '-00:01', '+00:01', '+15:59', '-15:59', '+16:00', '-16:00'];
    const texts = ['0000', '0001', '9999'].flatMap((year) =>
      ['01-01T00:00:00', '12-31T23:59:59'].flatMap((day) =>
        fractions.flatMap((fraction) =>
          offsets.map((offset) => `${year}-${day}${fraction}${offset}`),
        ),
      ),
    );
    const accepted = texts.filter(
      (text) => createCardRequestSchema.shape.dueAt.safeParse(text).success,
    );
    expect(accepted.length).toBeGreaterThan(0);
    for (const text of accepted) {
      const stored = await testDb().prisma.$queryRaw<
        { at: Date }[]
      >`SELECT ${text}::timestamptz AS at`.then(
        ([row]) => row?.at.toISOString(),
        (error: unknown) => String(error),
      );
      expect({ text, stored }).toEqual({ text, stored: new Date(text).toISOString() });
    }
  });

  // The matrix of the card routes: an Organization Owner with a workspace episode writes as that
  // episode, and one whose episode is DEACTIVATED keeps only the organization's read grant.
  it.each([
    ['an effective MEMBER episode', 'MEMBER', 'ACTIVE', 403],
    ['an effective OWNER episode', 'OWNER', 'ACTIVE', 200],
    ['a DEACTIVATED OWNER episode', 'OWNER', 'DEACTIVATED', 403],
  ] as const)(
    'answers an Organization Owner with %s as that episode',
    async (_case, role, status, expected) => {
      const s = await setup();
      const caller = await actorIn(s, 'organization owner');
      await insertWorkspaceMembership(fixtureClient(), {
        workspaceId: s.workspaceId,
        organizationId: s.organizationId,
        userId: caller.userId,
        organizationMembershipId: caller.episodeId ?? undefined,
        role,
        status,
        deactivatedAt: status === 'DEACTIVATED' ? ENDED_AT : null,
      });
      const payload = body({ assigneeUserId: s.owner.userId, reviewerUserId: s.owner.userId });
      const response = await create(caller.token, s.boardId, payload);
      if (expected === 200) {
        expectCreated(response);
        return;
      }
      expectError(response, 'FORBIDDEN', 403);
      expect(await receiptOf(payload.operationId)).toMatchObject({ status: 'REJECTED' });
      expect(await boardState(s.boardId)).toMatchObject({ cards: 0 });
    },
  );

  it('refuses an archived board with BOARD_ARCHIVED, owners included, after the authority check', async () => {
    const s = await setup();
    const archived = await boardIn(s.workspaceId, s.owner.userId, 'ARCHIVED');
    const both = { assigneeUserId: s.owner.userId, reviewerUserId: s.owner.userId };
    const payload = body(both);
    expectError(await create(s.owner.token, archived, payload), 'BOARD_ARCHIVED', 409);
    expect(await receiptOf(payload.operationId)).toMatchObject({
      status: 'REJECTED',
      outcomeCode: 'BOARD_ARCHIVED',
    });
    const member = await actorIn(s, 'workspace member');
    expectError(await create(member.token, archived, body(both)), 'FORBIDDEN', 403);
    expect(await boardState(archived)).toMatchObject({ revision: 0, cards: 0 });
  });

  // No route puts a board in a pending workspace or an owner episode there; the check guards the
  // command against that state all the same.
  it('refuses a board of a pending workspace with WORKSPACE_NOT_ACTIVE', async () => {
    const s = await setup();
    const pending = await workspaceIn(s.organizationId, s.owner.userId, 'PENDING_ACTIVATION');
    const owner = await workspaceActorIn(pending, s.organizationId, 'workspace owner');
    await makeEligible(owner);
    const boardId = await boardIn(pending, owner.userId);
    const payload = body({ assigneeUserId: owner.userId, reviewerUserId: owner.userId });
    expectError(await create(owner.token, boardId, payload), 'WORKSPACE_NOT_ACTIVE', 409);
    expect(await receiptOf(payload.operationId)).toMatchObject({
      status: 'REJECTED',
      outcomeCode: 'WORKSPACE_NOT_ACTIVE',
    });
    expect(await boardState(boardId)).toMatchObject({ revision: 0, cards: 0 });
    // The authority comes first: a member is refused as a member, even here.
    const member = await workspaceActorIn(pending, s.organizationId, 'workspace member');
    const refused = body({ assigneeUserId: owner.userId, reviewerUserId: owner.userId });
    expectError(await create(member.token, boardId, refused), 'FORBIDDEN', 403);
    expect(await receiptOf(refused.operationId)).toMatchObject({ outcomeCode: 'FORBIDDEN' });
    // The workspace comes before the board: an archived board there is not BOARD_ARCHIVED.
    const archived = await boardIn(pending, owner.userId, 'ARCHIVED');
    expectError(
      await create(
        owner.token,
        archived,
        body({ assigneeUserId: owner.userId, reviewerUserId: owner.userId }),
      ),
      'WORKSPACE_NOT_ACTIVE',
      409,
    );
  });

  it('answers a duplicate with the stored outcome and creates nothing more', async () => {
    const s = await setup();
    const payload = body({ assigneeUserId: s.owner.userId, reviewerUserId: s.owner.userId });
    const first = expectCreated(await create(s.owner.token, s.boardId, payload));
    const after = await boardState(s.boardId);
    expect(expectCreated(await create(s.owner.token, s.boardId, payload))).toEqual(first);
    expect(await boardState(s.boardId)).toEqual(after);
    expect(after).toMatchObject({ revision: 1, cards: 1, changes: 1, jobs: 1 });
    // The same ID with another payload is another intent, and so is the same body on another board.
    expectError(
      await create(s.owner.token, s.boardId, { ...payload, title: 'Another title' }),
      'OPERATION_ID_REUSED',
      409,
    );
    const otherBoard = await boardIn(s.workspaceId, s.owner.userId);
    expectError(await create(s.owner.token, otherBoard, payload), 'OPERATION_ID_REUSED', 409);
    expect(await boardState(otherBoard)).toMatchObject({ revision: 0, cards: 0 });
  });

  it('answers a duplicate from a caller who can no longer read the board with 403, not the stored outcome', async () => {
    const s = await setup();
    const payload = body({ assigneeUserId: s.owner.userId, reviewerUserId: s.owner.userId });
    expectCreated(await create(s.owner.token, s.boardId, payload));
    await fixtureClient().query(
      `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now()
        WHERE id = $1`,
      [s.owner.workspaceEpisodeId],
    );
    expectError(await create(s.owner.token, s.boardId, payload), 'FORBIDDEN', 403);
  });

  it('refuses an operation ID outside the horizon before the transaction: nothing stored', async () => {
    const s = await setup();
    const issued = Date.now() - 25 * 3_600_000;
    const operationId = createUuidV7Generator({
      now: () => issued,
      randomBytes: (target) => {
        randomFillSync(target);
      },
    })();
    const payload = body({
      operationId,
      assigneeUserId: s.owner.userId,
      reviewerUserId: s.owner.userId,
    });
    const before = await boardState(s.boardId);
    expectError(await create(s.owner.token, s.boardId, payload), 'OPERATION_EXPIRED', 400);
    expect(await receiptOf(operationId)).toBeUndefined();
    expect(await boardState(s.boardId)).toEqual(before);
  });

  it('answers an unknown board with 404 and stores nothing', async () => {
    const s = await setup();
    const payload = body({ assigneeUserId: s.owner.userId, reviewerUserId: s.owner.userId });
    expectError(await create(s.owner.token, uuidv7(), payload), 'NOT_FOUND', 404);
    expect(await receiptOf(payload.operationId)).toBeUndefined();
  });

  it('answers 401 without a session and 403 EMAIL_NOT_VERIFIED for an unverified account', async () => {
    const s = await setup();
    const payload = body({ assigneeUserId: s.owner.userId, reviewerUserId: s.owner.userId });
    expectError(
      await api().post(`/boards/${s.boardId}/cards`).send(payload),
      'UNAUTHENTICATED',
      401,
    );
    const unverified = await account();
    expectError(await create(unverified.token, s.boardId, payload), 'EMAIL_NOT_VERIFIED', 403);
    expect(await receiptOf(payload.operationId)).toBeUndefined();
  });

  it('answers a malformed body and a malformed board ID with their field paths', async () => {
    const s = await setup();
    expectFields(
      await create(s.owner.token, s.boardId, {
        ...body({ assigneeUserId: 'someone', title: ' ' }),
        dueAt: '2026-12-24T17:00:00',
      }),
      ['body.assigneeUserId', 'body.dueAt', 'body.title'],
    );
    expectFields(await create(s.owner.token, 'board', body({ assigneeUserId: s.owner.userId })), [
      'params.boardId',
    ]);
  });

  it('follows its row of the path table: locks top-down and one revision step', async () => {
    const s = await setup();
    const locks: PathLock[] = [];
    useTransactionHooks({
      beforeLock: ({ label, level, table, mode }) => {
        if (label === 'card.create') locks.push({ level, table, mode });
      },
    });
    const path: CardPath = CARD_PATHS['card.create'];
    const payload = body({ assigneeUserId: s.owner.userId, reviewerUserId: s.owner.userId });
    expectCreated(await create(s.owner.token, s.boardId, payload));
    expect(locks).toEqual(path.locks);
    expect(await revisionOf(s.boardId)).toBe(path.advancesBoardRevision ? 1 : 0);
  });

  it('allows 600 card commands per account in an hour, then answers 429 and stores nothing', async () => {
    expect(CARD_WRITE_LIMIT).toEqual({
      name: 'card.write',
      by: 'account',
      limit: 600,
      windowSeconds: 3600,
    });
    const s = await setup();
    // The limiter is filled directly: 599 requests would take most of a test's time.
    for (let count = 0; count < 599; count += 1) {
      rateLimiter().consume('card.write', s.owner.userId, 600, 3600);
    }
    const both = { assigneeUserId: s.owner.userId, reviewerUserId: s.owner.userId };
    expectCreated(await create(s.owner.token, s.boardId, body(both)));
    const refused = body(both);
    expectLimited(await create(s.owner.token, s.boardId, refused), 3600);
    expect(await receiptOf(refused.operationId)).toBeUndefined();
  });
});

it('reconciliation never answers a stored field path as a result reference', async () => {
  const s = await setup();
  const { cardId } = expectCreated(
    await create(
      s.owner.token,
      s.boardId,
      body({ assigneeUserId: s.owner.userId, reviewerUserId: s.owner.userId }),
    ),
  );
  // A refusal on an existing card, as a later card command stores one.
  const operationId = uuidv7();
  await fixtureClient().query(
    `INSERT INTO operation_receipts (id, actor_user_id, command_type, payload_hash, target_type,
                                     target_id, card_id, status, outcome_code, result_ref)
     VALUES ($1, $2, 'card.test', '\\x00', 'card', $3, $3, 'REJECTED', 'ASSIGNMENT_INVALID',
             '{"field": "body.reviewerUserId"}')`,
    [operationId, s.owner.userId, cardId],
  );
  const response = await as(s.owner.token).post(`/operations/${operationId}/reconcile`).send({});
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({
    data: { status: 'REJECTED', outcomeCode: 'ASSIGNMENT_INVALID', resultRef: null },
  });
});

describe('the review policy against the first card (V-02)', () => {
  it('a policy change waits for a creation that holds the workspace row, then answers REVIEW_POLICY_LOCKED', async () => {
    const s = await setup();
    const barrier = useBarrier();
    const held = barrier.checkpoint('creation before COMMIT', 'beforeCommit', {
      label: 'card.create',
    });
    const payload = body({ assigneeUserId: s.owner.userId, reviewerUserId: s.owner.userId });
    const creation = create(s.owner.token, s.boardId, payload).then((response) => response);
    await held.reached;
    const change = as(s.owner.token)
      .patch(`/workspaces/${s.workspaceId}`)
      .send({ reviewRequired: false })
      .then((response) => response);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.waitEventType).toBe('Lock');
    held.release();
    expectCreated(await creation);
    expectError(await change, 'REVIEW_POLICY_LOCKED', 409);
    const [row] = await testDb().prisma.$queryRaw<{ reviewRequired: boolean }[]>`
      SELECT review_required AS "reviewRequired" FROM workspaces WHERE id = ${s.workspaceId}::uuid`;
    expect(row?.reviewRequired).toBe(true);
  });

  it('a creation waits for a policy change that holds the workspace row, then applies the new policy', async () => {
    const s = await setup();
    const barrier = useBarrier();
    const held = barrier.checkpoint('policy change before COMMIT', 'beforeCommit', {
      label: 'workspace.update',
    });
    const change = as(s.owner.token)
      .patch(`/workspaces/${s.workspaceId}`)
      .send({ reviewRequired: false })
      .then((response) => response);
    await held.reached;
    // Without a reviewer: valid only under the new policy.
    const payload = body({ assigneeUserId: s.owner.userId });
    const creation = create(s.owner.token, s.boardId, payload).then((response) => response);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.waitEventType).toBe('Lock');
    held.release();
    expect((await change).status).toBe(200);
    const { cardId } = expectCreated(await creation);
    const [card] = await testDb().prisma.$queryRaw<{ reviewer: string | null }[]>`
      SELECT reviewer_user_id AS reviewer FROM cards WHERE id = ${cardId}::uuid`;
    expect(card?.reviewer).toBeNull();
  });
});

it('logs a refusal as a warning with its code, and never a card text, a name, an email address or a token', async () => {
  const s = await setup();
  const mark = logMark();
  const payload = body({ assigneeUserId: s.owner.userId });
  expectRefused(
    await create(s.owner.token, s.boardId, payload),
    'ASSIGNMENT_INVALID',
    'body.reviewerUserId',
  );
  expect(logged('card.command', mark)).toMatchObject([
    {
      level: WARN,
      status: 'REJECTED',
      code: 'ASSIGNMENT_INVALID',
      operationId: payload.operationId,
    },
  ]);
  expectNoSecretLogged();
});
