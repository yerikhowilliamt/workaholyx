// The owner's decision on a case (FR-30, System Design §4.4, §4.5, §4.8.2; V-03, V-06), on real PostgreSQL: who may preview and confirm, that a preview writes nothing,
// what a confirmation of PRESERVE_SAVED writes and leaves alone, the stale preview, the outcomes
// that cannot be applied yet, a settled matter that stays settled, the jobs a closure queues, the
// notification and the signals. The race against a registration in flight is in
// case-closure-race.e2e-spec.ts.
import {
  casePreviewSchema,
  caseResolutionResultSchema,
  disputeCaseSchema,
} from '@workaholyx/contracts';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import {
  ApiLogger,
  createJsonLogger,
  WORKER_SERVICE,
} from '../../src/common/logging/logger.module';
import { createFinalizeChangeWindowHandler } from '../../src/modules/jobs/finalize-change-window.handler';
import { JOB_RUNNER_DEFAULTS, JobRunner } from '../../src/modules/jobs/job-runner';
import { RealtimePublisher } from '../../src/modules/realtime/realtime-publisher';
import {
  type Actor,
  claimCase,
  conflictCase,
  createCard,
  expectOk,
  manualDispute,
  outcomesFor,
  post,
  previewCase,
  readyToResolve,
  resolveCase,
} from '../support/case-scene';
import {
  boardRevisionOfCard,
  bodyFor,
  COMMENTS,
  dataOf,
  deletionScene,
  type DeletionScene,
  disputeTheRequest,
  preparedCard,
  requestDeletion,
  requestOf,
  runFinalizer,
  versionOf,
} from '../support/deletion-scene';
import {
  account,
  api,
  appGet,
  as,
  expectCommentRecorded,
  expectError,
  expectFields,
  expectLimited,
  expectRecorded,
  fixtureClient,
  logged,
  logMark,
  rateLimiter,
  recordSecret,
  setupGovernanceApp,
  testDb,
  workspaceActorIn,
} from '../support/governance-app';
import { setChangeWindow } from '../support/fixtures';

jest.setTimeout(60_000);

setupGovernanceApp();

let s: DeletionScene;
beforeAll(async () => {
  s = await deletionScene();
});

interface CaseRow {
  readonly status: string;
  readonly revision: number;
  readonly closedAt: Date | null;
}

async function caseRow(caseId: string): Promise<CaseRow> {
  const [row] = await testDb().prisma.$queryRaw<CaseRow[]>`
    SELECT status::text AS status, case_revision::integer AS revision, closed_at AS "closedAt"
      FROM dispute_cases WHERE id = ${caseId}::uuid`;
  if (row === undefined) throw new Error('No such case.');
  return row;
}

interface ChangeRow {
  readonly finality: string;
  readonly finalizedAt: Date | null;
  readonly closesAt: Date | null;
  readonly type: string;
}

async function changeOf(changeId: string): Promise<ChangeRow> {
  const [row] = await testDb().prisma.$queryRaw<ChangeRow[]>`
    SELECT finality::text AS finality, finalized_at AS "finalizedAt",
           dispute_closes_at AS "closesAt", change_type::text AS type
      FROM card_changes WHERE id = ${changeId}::uuid`;
  if (row === undefined) throw new Error('No such change.');
  return row;
}

const count = async (sql: Promise<{ n: bigint }[]>): Promise<number> => Number((await sql)[0]?.n);

const decisionsOf = (caseId: string) =>
  count(testDb().prisma.$queryRaw`
    SELECT count(*) AS n FROM dispute_decisions WHERE case_id = ${caseId}::uuid`);

const changesOf = (cardId: string) =>
  count(testDb().prisma.$queryRaw`
    SELECT count(*) AS n FROM card_changes WHERE card_id = ${cardId}::uuid`);

const receiptsOf = (cardId: string) =>
  count(testDb().prisma.$queryRaw`
    SELECT count(*) AS n FROM operation_receipts WHERE card_id = ${cardId}::uuid`);

const jobsOf = (type: string, cardId: string) =>
  testDb().prisma.$queryRaw<{ status: string; key: string; payload: unknown }[]>`
    SELECT status::text AS status, idempotency_key AS key, payload
      FROM jobs WHERE type = ${type}::job_type AND payload ->> 'cardId' = ${cardId}`;

const notificationsOf = (caseId: string) =>
  testDb().prisma.$queryRaw<
    { to: string; actor: string; key: string; change: string | null; caseId: string | null }[]
  >`
    SELECT recipient_user_id AS "to", actor_user_id AS actor, dedupe_key AS key,
           card_change_id AS change, dispute_case_id AS "caseId"
      FROM notifications WHERE event_type = 'DISPUTE_RESOLVED'::notification_event
       AND dispute_case_id = ${caseId}::uuid`;

/** The job runner of the real finalizer, as the worker builds it. */
function runner(): JobRunner {
  const logger = new ApiLogger(createJsonLogger({ write: () => undefined }, WORKER_SERVICE));
  return new JobRunner(
    testDb().prisma,
    { current: () => 'ready' },
    { FINALIZE_CHANGE_WINDOW: createFinalizeChangeWindowHandler({ prisma: testDb().prisma }) },
    { ...JOB_RUNNER_DEFAULTS, logger },
  );
}

/** Runs the runner until it claims nothing: every job due now is done. */
async function drain(): Promise<void> {
  for (let run = 0; run < 20; run += 1) if ((await runner().runOnce()) === 0) return;
}

const receiptOf = async (operationId: string): Promise<Record<string, unknown> | undefined> => {
  const [row] = await testDb().prisma.$queryRaw<Record<string, unknown>[]>`
    SELECT status::text AS status, outcome_code AS "outcomeCode", result_ref AS "resultRef",
           command_type AS "commandType"
      FROM operation_receipts WHERE id = ${operationId}::uuid`;
  return row;
};

/** A case with a conflict proposal and a manual objection, both against the assignee's start. */
async function twoObjectionCase() {
  const scene = await conflictCase(s);
  const manual = await manualDispute(s.reviewer, scene.cardId, scene.targetChangeId);
  return { ...scene, manualObjectionId: manual.objectionId };
}

// ---------------------------------------------------------------------------------------------

describe('who may preview and confirm (FR-37)', () => {
  it.each(['preview', 'resolve'] as const)(
    '%s: only the handler; every other caller is refused as the matrix says',
    async (route) => {
      const scene = await conflictCase(s);
      // The body of a confirmation that is well formed and current, written by hand because
      // nobody may preview yet.
      const unclaimed = {
        operationId: uuidv7(),
        caseRevision: (await caseRow(scene.caseId)).revision,
        outcomes: await outcomesFor(scene.caseId),
        reason: recordSecret('Reason'),
        confirmedImpact: {
          outcomes: [
            {
              objectionId: scene.objectionId,
              outcome: 'PRESERVE_SAVED',
              targetChangeId: scene.targetChangeId,
              resultingChange: null,
              supersedes: [],
            },
          ],
        },
      };
      const send = (actor: Actor, body: object = unclaimed) =>
        route === 'preview'
          ? previewCase(actor, scene.caseId, [])
          : resolveCase(actor, scene.caseId, { ...body, operationId: uuidv7() });
      // Nobody handles the case yet: an owner is not its handler.
      expectError(await send(s.owner), 'NOT_CASE_HANDLER', 403);

      await claimCase(s.owner, scene.caseId);
      const { body } = await readyToResolve(s.owner, scene.caseId);
      expectError(await send(s.otherOwner, body), 'NOT_CASE_HANDLER', 403);
      expectError(await send(s.assignee, body), 'FORBIDDEN', 403);
      expectError(await send(s.reviewer, body), 'FORBIDDEN', 403);
      expectError(await send(s.organizationOwner, body), 'FORBIDDEN', 403);
      expect(await decisionsOf(scene.caseId)).toBe(0);
      expect((await caseRow(scene.caseId)).status).toBe('OPEN');
    },
  );

  it.each(['none', 'organization member', 'ended in workspace', 'other workspace owner'] as const)(
    'answers a caller who is %s as the card read does, and a malformed or unknown case',
    async (state) => {
      const scene = await conflictCase(s);
      await claimCase(s.owner, scene.caseId);
      const actor = await workspaceActorIn(s.workspaceId, s.organizationId, state);
      const read = await as(actor.token).get(`/cards/${scene.cardId}`);
      expect([403, 404]).toContain(read.status);
      for (const response of [
        await previewCase(actor, scene.caseId, []),
        await resolveCase(actor, scene.caseId, (await readyToResolve(s.owner, scene.caseId)).body),
      ]) {
        expect(response.status).toBe(read.status);
        expect((response.body as { code: string }).code).toBe((read.body as { code: string }).code);
      }
      expect(await decisionsOf(scene.caseId)).toBe(0);
    },
  );

  it('answers 401 without a session, 403 EMAIL_NOT_VERIFIED, 404 for an unknown case and 400 for a malformed ID', async () => {
    const unknown = uuidv7();
    for (const route of ['preview', 'resolve']) {
      expectError(await api().post(`/cases/${unknown}/${route}`).send({}), 'UNAUTHENTICATED', 401);
    }
    const unverified = await account();
    expectError(await previewCase(unverified, unknown, []), 'EMAIL_NOT_VERIFIED', 403);
    expectError(await resolveCase(unverified, unknown, {}), 'EMAIL_NOT_VERIFIED', 403);
    expectError(await previewCase(s.owner, unknown, []), 'NOT_FOUND', 404);
    expectFields(await previewCase(s.owner, 'not-an-id', []), ['params.caseId']);
    expectFields(
      await resolveCase(s.owner, 'not-an-id', {
        operationId: uuidv7(),
        caseRevision: 0,
        outcomes: [],
        reason: 'Reason',
        confirmedImpact: { outcomes: [] },
      }),
      ['params.caseId'],
    );
    expectFields(await resolveCase(s.owner, uuidv7(), {}), [
      'body.caseRevision',
      'body.confirmedImpact',
      'body.operationId',
      'body.outcomes',
      'body.reason',
    ]);
  });
});

describe('the preview', () => {
  it('shows what may be chosen for each kind of objection, the revision and the impact, and writes nothing', async () => {
    const scene = await twoObjectionCase();
    await claimCase(s.owner, scene.caseId);
    const before = {
      case: await caseRow(scene.caseId),
      receipts: await receiptsOf(scene.cardId),
      changes: await changesOf(scene.cardId),
      version: await versionOf(scene.cardId),
      board: await boardRevisionOfCard(scene.cardId),
      target: await changeOf(scene.targetChangeId),
    };

    const outcomes = await outcomesFor(scene.caseId);
    const preview = casePreviewSchema.parse(
      dataOf(expectOk(await previewCase(s.owner, scene.caseId, outcomes))),
    );
    expect(preview).toEqual({
      caseId: scene.caseId,
      cardId: scene.cardId,
      caseRevision: before.case.revision,
      cardVersion: before.version,
      objections: [
        { objectionId: scene.objectionId, allowedOutcomes: ['PRESERVE_SAVED', 'SELECT_PROPOSAL'] },
        {
          objectionId: scene.manualObjectionId,
          allowedOutcomes: ['PRESERVE_SAVED', 'GRANT_CORRECTION'],
        },
      ],
      impact: {
        outcomes: [
          {
            objectionId: scene.objectionId,
            outcome: 'PRESERVE_SAVED',
            targetChangeId: scene.targetChangeId,
            resultingChange: null,
            supersedes: [],
          },
          {
            objectionId: scene.manualObjectionId,
            outcome: 'PRESERVE_SAVED',
            targetChangeId: scene.targetChangeId,
            resultingChange: null,
            supersedes: [],
          },
        ],
      },
    });

    expect({
      case: await caseRow(scene.caseId),
      receipts: await receiptsOf(scene.cardId),
      changes: await changesOf(scene.cardId),
      version: await versionOf(scene.cardId),
      board: await boardRevisionOfCard(scene.cardId),
      target: await changeOf(scene.targetChangeId),
    }).toEqual(before);
    expect(await decisionsOf(scene.caseId)).toBe(0);
  });

  it('accepts a preview of some of the objections, or of none: its impact covers the ones chosen', async () => {
    const scene = await twoObjectionCase();
    await claimCase(s.owner, scene.caseId);
    const none = casePreviewSchema.parse(
      dataOf(expectOk(await previewCase(s.owner, scene.caseId, []))),
    );
    expect(none.impact.outcomes).toEqual([]);
    expect(none.objections).toHaveLength(2);
    const some = casePreviewSchema.parse(
      dataOf(
        expectOk(
          await previewCase(s.owner, scene.caseId, [
            { objectionId: scene.manualObjectionId, outcome: 'PRESERVE_SAVED' },
          ]),
        ),
      ),
    );
    expect(some.impact.outcomes.map((item) => item.objectionId)).toEqual([scene.manualObjectionId]);
  });

  it('refuses an outcome the objection does not offer or that cannot be applied yet, and an ID that does not fit', async () => {
    const scene = await twoObjectionCase();
    await claimCase(s.owner, scene.caseId);
    const choose = (objectionId: string, outcome: string) => [{ objectionId, outcome }];
    // Not offered for the kind: the same refusal.
    for (const wrong of [
      choose(scene.objectionId, 'GRANT_CORRECTION'),
      choose(scene.manualObjectionId, 'SELECT_PROPOSAL'),
    ]) {
      const response = await previewCase(s.owner, scene.caseId, wrong);
      expectError(response, 'RESOLUTION_NOT_APPLICABLE', 409);
      expect((response.body as { errors: { field: string }[] }).errors[0]?.field).toBe(
        'body.outcomes',
      );
    }
    // An objection that is not in the case, and one named twice.
    expectFields(await previewCase(s.owner, scene.caseId, choose(uuidv7(), 'PRESERVE_SAVED')), [
      'body.outcomes',
    ]);
    const twice = [
      ...choose(scene.objectionId, 'PRESERVE_SAVED'),
      ...choose(scene.objectionId, 'PRESERVE_SAVED'),
    ];
    expectFields(await previewCase(s.owner, scene.caseId, twice), ['body.outcomes']);
    expectFields(
      await previewCase(s.owner, scene.caseId, choose(scene.objectionId, 'DELETE_EVERYTHING')),
      ['body.outcomes.0.outcome'],
    );
  });

  it('answers CASE_CLOSED for a closed case', async () => {
    const scene = await conflictCase(s);
    await claimCase(s.owner, scene.caseId);
    const { body } = await readyToResolve(s.owner, scene.caseId);
    expectOk(await resolveCase(s.owner, scene.caseId, body));
    expectError(await previewCase(s.owner, scene.caseId, []), 'CASE_CLOSED', 409);
  });
});

describe('the confirmation of PRESERVE_SAVED', () => {
  it('closes the case: decision, outcomes, settled targets, objections, board revision, no window, the card unfrozen', async () => {
    const scene = await twoObjectionCase();
    await claimCase(s.owner, scene.caseId);
    const edit = async () =>
      as(s.owner.token)
        .patch(`/cards/${scene.cardId}`)
        .send(await bodyFor(s.owner, scene.cardId, { priority: 'HIGH' }));
    expectError(await edit(), 'CARD_UNDER_CASE', 409);

    const { body } = await readyToResolve(s.owner, scene.caseId);
    const before = {
      case: await caseRow(scene.caseId),
      version: await versionOf(scene.cardId),
      board: await boardRevisionOfCard(scene.cardId),
      changes: await changesOf(scene.cardId),
      target: await changeOf(scene.targetChangeId),
    };
    const answer = caseResolutionResultSchema.parse(
      dataOf(expectOk(await resolveCase(s.owner, scene.caseId, body))),
    );
    expect(answer).toMatchObject({
      caseId: scene.caseId,
      cardId: scene.cardId,
      version: before.version,
    });

    const [decision] = await testDb().prisma.$queryRaw<
      { by: string; reason: string; revision: number; impact: unknown }[]
    >`
      SELECT decided_by_user_id AS by, reason, confirmed_case_revision::integer AS revision,
             confirmed_impact AS impact
        FROM dispute_decisions WHERE id = ${answer.decisionId}::uuid`;
    expect(decision).toEqual({
      by: s.owner.userId,
      reason: body.reason,
      revision: before.case.revision,
      impact: body.confirmedImpact,
    });
    const outcomes = await testDb().prisma.$queryRaw<
      { objectionId: string; outcome: string; resulting: string | null }[]
    >`
      SELECT objection_id AS "objectionId", outcome::text AS outcome,
             resulting_change_id AS resulting
        FROM dispute_objection_outcomes WHERE decision_id = ${answer.decisionId}::uuid
       ORDER BY objection_id`;
    expect(outcomes).toEqual(
      [scene.objectionId, scene.manualObjectionId]
        .sort()
        .map((objectionId) => ({ objectionId, outcome: 'PRESERVE_SAVED', resulting: null })),
    );

    const target = await changeOf(scene.targetChangeId);
    expect(target.finality).toBe('RESOLVED');
    expect(target.finalizedAt).not.toBeNull();
    expect(target.closesAt).toEqual(before.target.closesAt);
    const statuses = await testDb().prisma.$queryRaw<{ status: string }[]>`
      SELECT DISTINCT status::text AS status FROM dispute_objections
       WHERE case_id = ${scene.caseId}::uuid`;
    expect(statuses).toEqual([{ status: 'RESOLVED' }]);
    const closed = await caseRow(scene.caseId);
    expect(closed.status).toBe('CLOSED');
    expect(closed.closedAt).not.toBeNull();
    // The decision records the revision it confirmed, which is the case's at commit.
    expect(closed.revision).toBe(before.case.revision);
    expect(await boardRevisionOfCard(scene.cardId)).toBe(before.board + 1);
    expect(await versionOf(scene.cardId)).toBe(before.version);
    expect(await changesOf(scene.cardId)).toBe(before.changes);

    // The card moves again.
    expectOk(await edit());
  });

  it('answers CASE_CLOSED to another decision, and the stored answer to a duplicate', async () => {
    const scene = await conflictCase(s);
    await claimCase(s.owner, scene.caseId);
    const { body } = await readyToResolve(s.owner, scene.caseId);
    const first = dataOf(expectOk(await resolveCase(s.owner, scene.caseId, body)));
    expect(dataOf(expectOk(await resolveCase(s.owner, scene.caseId, body)))).toEqual(first);
    expect(await decisionsOf(scene.caseId)).toBe(1);
    expectError(
      await resolveCase(s.owner, scene.caseId, { ...body, operationId: uuidv7() }),
      'CASE_CLOSED',
      409,
    );
    expectError(
      await resolveCase(s.owner, scene.caseId, { ...body, reason: 'Another reason' }),
      'OPERATION_ID_REUSED',
      409,
    );
    expect(await decisionsOf(scene.caseId)).toBe(1);
  });

  it('refuses a stale preview: an objection that joined after it, and an impact changed by the client', async () => {
    const scene = await conflictCase(s);
    await claimCase(s.owner, scene.caseId);
    const { body } = await readyToResolve(s.owner, scene.caseId);
    const revision = (await caseRow(scene.caseId)).revision;

    // The same revision with another impact: what was confirmed is not what the case would do.
    const impact = body.confirmedImpact as { outcomes: { targetChangeId: string }[] };
    const tampered = {
      outcomes: impact.outcomes.map((item) => ({ ...item, targetChangeId: uuidv7() })),
    };
    expectError(
      await resolveCase(s.owner, scene.caseId, { ...body, confirmedImpact: tampered }),
      'PREVIEW_STALE',
      409,
    );

    // A second objection joins: the revision moved, so the confirmation is refused, not a 400
    // for the outcome it misses (V-06).
    await manualDispute(s.reviewer, scene.cardId, scene.targetChangeId);
    expect((await caseRow(scene.caseId)).revision).toBeGreaterThan(revision);
    expectError(
      await resolveCase(s.owner, scene.caseId, { ...body, operationId: uuidv7() }),
      'PREVIEW_STALE',
      409,
    );
    expect(await decisionsOf(scene.caseId)).toBe(0);
    expect((await caseRow(scene.caseId)).status).toBe('OPEN');

    // A fresh preview of both is confirmed.
    const fresh = await readyToResolve(s.owner, scene.caseId);
    expectOk(await resolveCase(s.owner, scene.caseId, fresh.body));
  });

  it('wants one outcome for every objection and a reason, and writes nothing otherwise', async () => {
    const scene = await twoObjectionCase();
    await claimCase(s.owner, scene.caseId);
    const [first] = await outcomesFor(scene.caseId);
    const { body } = await readyToResolve(s.owner, scene.caseId);
    const partial = await readyToResolve(s.owner, scene.caseId, first === undefined ? [] : [first]);
    // Missing an objection, naming one twice and naming one of another case.
    for (const wrong of [
      partial.body,
      { ...body, outcomes: [...body.outcomes, ...body.outcomes.slice(0, 1)] },
      {
        ...body,
        outcomes: [
          ...body.outcomes.slice(0, 1),
          { objectionId: uuidv7(), outcome: 'PRESERVE_SAVED' },
        ],
      },
    ]) {
      expectFields(await resolveCase(s.owner, scene.caseId, { ...wrong, operationId: uuidv7() }), [
        'body.outcomes',
      ]);
    }
    expectFields(await resolveCase(s.owner, scene.caseId, { ...body, reason: ' \n ' }), [
      'body.reason',
    ]);
    expectFields(await resolveCase(s.owner, scene.caseId, { ...body, reason: 'x'.repeat(5_001) }), [
      'body.reason',
    ]);
    expect(await decisionsOf(scene.caseId)).toBe(0);
    expect((await caseRow(scene.caseId)).status).toBe('OPEN');
    expectOk(await resolveCase(s.owner, scene.caseId, body));
  });

  it('refuses SELECT_PROPOSAL for a proposal that no decision can run, and writes nothing', async () => {
    // The owner's request to delete the card, sent from the version before the start, conflicts
    // with the start; a deletion request is not a command a decision runs.
    const cardId = await createCard(s);
    const base = await versionOf(cardId);
    expectOk(await post(s.assignee, `/cards/${cardId}/start`, await bodyFor(s.assignee, cardId)));
    const proposed = expectRecorded(
      await post(
        s.owner,
        `/cards/${cardId}/request-deletion`,
        await bodyFor(s.owner, cardId, {}, base),
      ),
    );
    const [start] = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM card_changes WHERE card_id = ${cardId}::uuid AND change_type = 'STARTED'`;
    await claimCase(s.owner, proposed.caseId);
    const { body, preview } = await readyToResolve(s.owner, proposed.caseId);
    expect(
      (preview.objections as { allowedOutcomes: string[] }[]).map((o) => o.allowedOutcomes),
    ).toEqual([['PRESERVE_SAVED']]);
    const response = await resolveCase(s.owner, proposed.caseId, {
      ...body,
      operationId: uuidv7(),
      outcomes: (await outcomesFor(proposed.caseId, 'SELECT_PROPOSAL')).slice(0, 1),
    });
    expectError(response, 'RESOLUTION_NOT_APPLICABLE', 409);
    expect((response.body as { errors: { field: string }[] }).errors[0]?.field).toBe(
      'body.outcomes',
    );
    expect(await decisionsOf(proposed.caseId)).toBe(0);
    expect((await changeOf(start?.id ?? '')).finality).toBe('UNDER_CASE');
  });

  it('is refused once the card is being deleted', async () => {
    const card = await preparedCard(s);
    expectOk(await requestDeletion(s, card.cardId));
    const { changeId } = await requestOf(card.cardId);
    const [created] = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM card_changes WHERE card_id = ${card.cardId}::uuid AND change_type = 'CREATED'`;
    const { caseId } = await manualDispute(s.assignee, card.cardId, created?.id ?? '');
    await claimCase(s.owner, caseId);
    const { body } = await readyToResolve(s.owner, caseId);
    // The state the finalizer would have left, made directly: an open case holds it back.
    await fixtureClient().query(
      `UPDATE card_deletion_requests SET status = 'PURGE_AUTHORIZED', purge_authorized_at = now()
        WHERE change_id = $1`,
      [changeId],
    );
    expectError(await resolveCase(s.owner, caseId, body), 'CARD_BEING_DELETED', 409);
    expect(await decisionsOf(caseId)).toBe(0);
  });
});

describe('a settled matter stays settled (V-03, V-06)', () => {
  it('answers STALE_FINAL to a later objection to the resolved change, whoever sends it and however it is worded', async () => {
    const scene = await conflictCase(s);
    await claimCase(s.owner, scene.caseId);
    const { body } = await readyToResolve(s.owner, scene.caseId);
    expectOk(await resolveCase(s.owner, scene.caseId, body));

    // Another participant's manual dispute, in other words.
    expectError(
      await post(s.reviewer, `/cards/${scene.cardId}/disputes`, {
        operationId: uuidv7(),
        targetChangeId: scene.targetChangeId,
        reason: recordSecret('Other words'),
        expectedOutcome: recordSecret('Another outcome'),
      }),
      'STALE_FINAL',
      409,
    );
    // The same owner's stale command, and another owner's.
    for (const owner of [s.owner, s.otherOwner]) {
      expectError(
        await post(
          owner,
          `/cards/${scene.cardId}/cancel`,
          await bodyFor(owner, scene.cardId, { reason: recordSecret('Stale') }, 0),
        ),
        'STALE_FINAL',
        409,
      );
    }
    expect((await caseRow(scene.caseId)).status).toBe('CLOSED');
  });

  it('keeps a resolved comment matter closed: a later edit from the same version answers STALE_FINAL', async () => {
    const card = await preparedCard(s);
    // Two edits of one comment from the same version: the second conflicts with the first.
    expectOk(await COMMENTS['comment-edit'](s, card));
    const recorded = expectCommentRecorded(await COMMENTS['comment-edit'](s, card));
    await claimCase(s.owner, recorded.caseId);
    const { body } = await readyToResolve(s.owner, recorded.caseId);
    expectOk(await resolveCase(s.owner, recorded.caseId, body));

    expectError(await COMMENTS['comment-edit'](s, card), 'STALE_FINAL', 409);
  });
});

describe('what a closure queues', () => {
  it('cleans the files whose removal is settled and none whose removal is still open', async () => {
    const card = await preparedCard(s);
    // A second file, then both removed: two removal changes, both open.
    expectOk(
      await post(
        s.assignee,
        `/cards/${card.cardId}/attachments`,
        await bodyFor(s.assignee, card.cardId, { uploadAttemptId: card.uploadAttemptId }),
      ),
    );
    for (const id of [card.attachmentId, card.uploadAttemptId]) {
      expectOk(
        await post(s.assignee, `/attachments/${id}/remove`, await bodyFor(s.assignee, card.cardId)),
      );
    }
    const removals = await testDb().prisma.$queryRaw<{ id: string; change: string }[]>`
      SELECT id, removed_change_id AS change FROM attachments
       WHERE card_id = ${card.cardId}::uuid AND state = 'REMOVED' ORDER BY id`;
    expect(removals).toHaveLength(2);
    const settled = removals.find((one) => one.id === card.attachmentId);
    const open = removals.find((one) => one.id === card.uploadAttemptId);
    if (settled === undefined || open === undefined) throw new Error('The files are missing.');

    const scene = await conflictCase(s, card.cardId);
    // The first removal's window runs out during the case: final, and no cleanup while it is open.
    await setChangeWindow(fixtureClient(), settled.change, {
      disputeClosesAt: new Date(Date.now() - 60_000),
      anchorVerified: true,
    });
    expect(await runFinalizer(settled.change, card.cardId)).toEqual({ outcome: 'succeeded' });
    expect((await changeOf(settled.change)).finality).toBe('FINAL');
    expect(await jobsOf('CLEAN_RETAINED_FILE', card.cardId)).toEqual([]);

    await claimCase(s.owner, scene.caseId);
    const { body } = await readyToResolve(s.owner, scene.caseId);
    expectOk(await resolveCase(s.owner, scene.caseId, body));

    const jobs = await jobsOf('CLEAN_RETAINED_FILE', card.cardId);
    // System Design §5.4.3: the key names the closure, so a cleanup run before it cannot block it.
    expect(jobs).toEqual([
      {
        status: 'PENDING',
        key: `CLEAN_RETAINED_FILE:${settled.id}:${scene.caseId}`,
        payload: { attachmentId: settled.id, cardId: card.cardId },
      },
    ]);
  });

  it('authorizes the purge of a pending request whose window ran out during a case on another change, once the case closes', async () => {
    const card = await preparedCard(s);
    expectOk(await requestDeletion(s, card.cardId));
    const { changeId } = await requestOf(card.cardId);
    const [created] = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM card_changes WHERE card_id = ${card.cardId}::uuid AND change_type = 'CREATED'`;
    const { caseId } = await manualDispute(s.assignee, card.cardId, created?.id ?? '');

    // The request's window runs out while the case is open: final, but held back.
    await setChangeWindow(fixtureClient(), changeId, {
      disputeClosesAt: new Date(Date.now() - 60_000),
      anchorVerified: true,
    });
    expect(await runFinalizer(changeId, card.cardId)).toEqual({ outcome: 'succeeded' });
    expect((await changeOf(changeId)).finality).toBe('FINAL');
    expect((await requestOf(card.cardId)).status).toBe('PENDING');

    await claimCase(s.owner, caseId);
    const { body } = await readyToResolve(s.owner, caseId);
    expectOk(await resolveCase(s.owner, caseId, body));
    const finalizers = await jobsOf('FINALIZE_CHANGE_WINDOW', card.cardId);
    expect(finalizers.map((job) => job.key)).toEqual([
      `FINALIZE_CHANGE_WINDOW:${changeId}:case:${caseId}`,
    ]);
    expect(finalizers[0]?.payload).toEqual({ changeId, cardId: card.cardId });

    await drain();
    expect((await requestOf(card.cardId)).status).toBe('PURGE_AUTHORIZED');
    const purges = await jobsOf('PURGE_CARD', card.cardId);
    expect(purges).toHaveLength(1);
    expect(purges[0]?.payload).toEqual({ cardId: card.cardId });
  });

  it('authorizes the purge when the decision upholds the request itself and its window has closed', async () => {
    const card = await preparedCard(s);
    expectOk(await requestDeletion(s, card.cardId));
    const { changeId } = await requestOf(card.cardId);
    const { caseId } = expectRecorded(await disputeTheRequest(s, card.cardId, changeId));
    await setChangeWindow(fixtureClient(), changeId, {
      disputeClosesAt: new Date(Date.now() - 60_000),
      anchorVerified: true,
    });
    await claimCase(s.owner, caseId);
    const { body } = await readyToResolve(s.owner, caseId);
    expectOk(await resolveCase(s.owner, caseId, body));
    expect((await changeOf(changeId)).finality).toBe('RESOLVED');

    await drain();
    expect((await requestOf(card.cardId)).status).toBe('PURGE_AUTHORIZED');
    expect(await jobsOf('PURGE_CARD', card.cardId)).toHaveLength(1);
  });

  it('queues nothing for a request whose window is still open, which stays pending', async () => {
    const card = await preparedCard(s);
    expectOk(await requestDeletion(s, card.cardId));
    const { changeId } = await requestOf(card.cardId);
    const [created] = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM card_changes WHERE card_id = ${card.cardId}::uuid AND change_type = 'CREATED'`;
    const { caseId } = await manualDispute(s.assignee, card.cardId, created?.id ?? '');
    await claimCase(s.owner, caseId);
    const { body } = await readyToResolve(s.owner, caseId);
    expectOk(await resolveCase(s.owner, caseId, body));

    expect(await jobsOf('FINALIZE_CHANGE_WINDOW', card.cardId)).toEqual([]);
    expect((await changeOf(changeId)).finality).toBe('OPEN');
    expect((await requestOf(card.cardId)).status).toBe('PENDING');
    await drain();
    expect(await jobsOf('PURGE_CARD', card.cardId)).toEqual([]);
  });
});

describe('what a closure leaves to the later jobs', () => {
  it('authorizes the purge of an upheld request only once its window has closed and its anchor is verified', async () => {
    const card = await preparedCard(s);
    expectOk(await requestDeletion(s, card.cardId));
    const { changeId } = await requestOf(card.cardId);
    const { caseId } = expectRecorded(await disputeTheRequest(s, card.cardId, changeId));
    await claimCase(s.owner, caseId);
    const { body } = await readyToResolve(s.owner, caseId);
    expectOk(await resolveCase(s.owner, caseId, body));
    expect((await changeOf(changeId)).finality).toBe('RESOLVED');

    const past = new Date(Date.now() - 60_000);
    const future = new Date(Date.now() + 3_600_000);
    const window = (disputeClosesAt: Date, anchorVerified?: boolean) =>
      setChangeWindow(fixtureClient(), changeId, { disputeClosesAt, anchorVerified });
    // The finalizer of the request's deadline, as the worker runs it, and what it left.
    const rerun = async () => {
      expect(await runFinalizer(changeId, card.cardId)).toEqual({ outcome: 'succeeded' });
      return (await requestOf(card.cardId)).status;
    };

    // The window is still open and the anchor unverified: the job the closure queued does nothing.
    await drain();
    expect((await requestOf(card.cardId)).status).toBe('PENDING');
    // The window has closed but the anchor is not verified.
    await window(past);
    expect(await rerun()).toBe('PENDING');
    // The anchor is verified but the window is still open.
    await window(future, true);
    expect(await rerun()).toBe('PENDING');
    expect(await jobsOf('PURGE_CARD', card.cardId)).toEqual([]);
    // Both: the purge is authorized, once.
    await window(past, true);
    expect(await rerun()).toBe('PURGE_AUTHORIZED');
    expect(await jobsOf('PURGE_CARD', card.cardId)).toHaveLength(1);
  });

  it('queues the cleanup of a file whose removal the decision settled, and of none whose removal is still open', async () => {
    const card = await preparedCard(s);
    expectOk(
      await post(
        s.assignee,
        `/cards/${card.cardId}/attachments`,
        await bodyFor(s.assignee, card.cardId, { uploadAttemptId: card.uploadAttemptId }),
      ),
    );
    for (const id of [card.attachmentId, card.uploadAttemptId]) {
      expectOk(
        await post(s.assignee, `/attachments/${id}/remove`, await bodyFor(s.assignee, card.cardId)),
      );
    }
    const removals = await testDb().prisma.$queryRaw<{ id: string; change: string }[]>`
      SELECT id, removed_change_id AS change FROM attachments
       WHERE card_id = ${card.cardId}::uuid AND state = 'REMOVED'`;
    const upheld = removals.find((one) => one.id === card.attachmentId);
    const open = removals.find((one) => one.id === card.uploadAttemptId);
    if (upheld === undefined || open === undefined) throw new Error('The files are missing.');

    // The reviewer disputes the first removal itself; the decision preserves it.
    const { caseId } = await manualDispute(s.reviewer, card.cardId, upheld.change);
    await claimCase(s.owner, caseId);
    const { body } = await readyToResolve(s.owner, caseId);
    expectOk(await resolveCase(s.owner, caseId, body));
    expect((await changeOf(upheld.change)).finality).toBe('RESOLVED');
    expect((await changeOf(open.change)).finality).toBe('OPEN');

    // System Design §5.4.3: the key names the closure, so a cleanup run before it cannot block it.
    expect(await jobsOf('CLEAN_RETAINED_FILE', card.cardId)).toEqual([
      {
        status: 'PENDING',
        key: `CLEAN_RETAINED_FILE:${upheld.id}:${caseId}`,
        payload: { attachmentId: upheld.id, cardId: card.cardId },
      },
    ]);
  });

  it('settles the change of every objection when the objections name different changes', async () => {
    const scene = await conflictCase(s);
    const [created] = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM card_changes WHERE card_id = ${scene.cardId}::uuid AND change_type = 'CREATED'`;
    if (created === undefined) throw new Error('The card has no creation change.');
    const manual = await manualDispute(s.reviewer, scene.cardId, created.id);
    expect(manual.caseId).toBe(scene.caseId);
    await claimCase(s.owner, scene.caseId);

    const preview = casePreviewSchema.parse(
      dataOf(expectOk(await previewCase(s.owner, scene.caseId, await outcomesFor(scene.caseId)))),
    );
    // Each outcome of the impact names the change of its own objection.
    expect(
      Object.fromEntries(
        preview.impact.outcomes.map((item) => [item.objectionId, item.targetChangeId]),
      ),
    ).toEqual({
      [scene.objectionId]: scene.targetChangeId,
      [manual.objectionId]: created.id,
    });

    const { body } = await readyToResolve(s.owner, scene.caseId);
    expectOk(await resolveCase(s.owner, scene.caseId, body));
    for (const changeId of [scene.targetChangeId, created.id]) {
      const settled = await changeOf(changeId);
      expect(settled.finality).toBe('RESOLVED');
      expect(settled.finalizedAt).not.toBeNull();
    }
  });
});

describe('who is told (FR-25) and what is signalled', () => {
  it('tells every submitter, every target actor, the assignee and the reviewer once, never the decider', async () => {
    const scene = await twoObjectionCase();
    // The other owner decides: the owner who made the conflict proposal is told, the assignee
    // (who made the challenged change and holds the card) and the reviewer (a submitter too).
    await claimCase(s.otherOwner, scene.caseId);
    const { body } = await readyToResolve(s.otherOwner, scene.caseId);
    const spy = jest.spyOn(appGet(RealtimePublisher), 'publish');
    expectOk(await resolveCase(s.otherOwner, scene.caseId, body));

    const told = await notificationsOf(scene.caseId);
    expect(told.map((row) => row.to).sort()).toEqual(
      [s.owner.userId, s.assignee.userId, s.reviewer.userId].sort(),
    );
    for (const row of told) {
      expect(row).toMatchObject({
        actor: s.otherOwner.userId,
        key: `DISPUTE_RESOLVED:${scene.caseId}`,
        change: null,
        caseId: scene.caseId,
      });
    }

    expect(spy).toHaveBeenCalledTimes(1);
    const signals = spy.mock.calls[0]?.[0] ?? [];
    expect(signals.map((signal) => signal.scope)).toEqual(
      expect.arrayContaining(['board', 'card', 'notifications']),
    );
    expect(signals.find((signal) => signal.scope === 'card')?.id).toBe(scene.cardId);
    spy.mockRestore();
  });

  it('does not tell the decider who also made the proposal and holds no role on the card', async () => {
    const scene = await conflictCase(s);
    await claimCase(s.owner, scene.caseId);
    const { body } = await readyToResolve(s.owner, scene.caseId);
    expectOk(await resolveCase(s.owner, scene.caseId, body));
    const told = await notificationsOf(scene.caseId);
    expect(told.map((row) => row.to).sort()).toEqual([s.assignee.userId, s.reviewer.userId].sort());
  });
});

describe('what the case shows after the decision', () => {
  it('has no decision while it is open and shows the decision with each outcome once it is closed', async () => {
    const scene = await twoObjectionCase();
    await claimCase(s.owner, scene.caseId);
    const read = async () =>
      disputeCaseSchema.parse(
        dataOf(expectOk(await as(s.otherOwner.token).get(`/cases/${scene.caseId}`))),
      );
    expect((await read()).decision).toBeNull();

    const { body } = await readyToResolve(s.owner, scene.caseId);
    const answer = dataOf(expectOk(await resolveCase(s.owner, scene.caseId, body)));
    const shown = await read();
    expect(shown).toMatchObject({ status: 'CLOSED', handler: { id: s.owner.userId } });
    expect(shown.closedAt).not.toBeNull();
    expect(shown.decision).toMatchObject({
      id: answer.decisionId,
      decidedBy: { id: s.owner.userId },
      reason: body.reason,
      confirmedCaseRevision: shown.caseRevision,
    });
    expect(shown.decision?.outcomes).toEqual(
      shown.objections.map((objection) => ({
        objectionId: objection.id,
        outcome: 'PRESERVE_SAVED',
        resultingChangeId: null,
      })),
    );
    expect(shown.objections.every((objection) => objection.status === 'RESOLVED')).toBe(true);
    expect(
      shown.objections.every((objection) => objection.targetChange.finality === 'RESOLVED'),
    ).toBe(true);
  });
});

describe('receipts, log and limit', () => {
  it('stores IDs only, logs IDs and codes, and keeps the reason out of both', async () => {
    const scene = await conflictCase(s);
    await claimCase(s.owner, scene.caseId);
    const { body } = await readyToResolve(s.owner, scene.caseId);
    const mark = logMark();
    const answer = dataOf(expectOk(await resolveCase(s.owner, scene.caseId, body)));
    expect(logged('card.command', mark)).toMatchObject([
      {
        command: 'case.resolve',
        status: 'APPLIED',
        code: 'OK',
        cardId: scene.cardId,
        operationId: body.operationId,
        userId: s.owner.userId,
      },
    ]);
    const receipt = await receiptOf(body.operationId);
    expect(receipt).toMatchObject({ commandType: 'case.resolve', status: 'APPLIED' });
    expect(receipt?.resultRef).toEqual({
      caseId: scene.caseId,
      decisionId: answer.decisionId,
      cardId: scene.cardId,
      version: answer.version,
    });
    expect(JSON.stringify(receipt)).not.toContain(body.reason);
  });

  it('stores a refusal as a REJECTED receipt and answers its duplicate the same', async () => {
    const scene = await conflictCase(s);
    await claimCase(s.owner, scene.caseId);
    const { body } = await readyToResolve(s.owner, scene.caseId);
    const stale = { ...body, caseRevision: body.caseRevision + 5 };
    expectError(await resolveCase(s.owner, scene.caseId, stale), 'PREVIEW_STALE', 409);
    expectError(await resolveCase(s.owner, scene.caseId, stale), 'PREVIEW_STALE', 409);
    expect(await receiptOf(body.operationId)).toMatchObject({
      status: 'REJECTED',
      outcomeCode: 'PREVIEW_STALE',
    });
  });

  it('counts a confirmation against card.write and a preview against nothing', async () => {
    const scene = await conflictCase(s);
    const handler = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace owner');
    await claimCase(handler, scene.caseId);
    const { body } = await readyToResolve(handler, scene.caseId);
    // The claim used one of the 600: fill the rest, until the limiter says it is full.
    for (;;) {
      try {
        rateLimiter().consume('card.write', handler.userId, 600, 3600);
      } catch {
        break;
      }
    }
    expectLimited(await resolveCase(handler, scene.caseId, body), 3600);
    expect(await receiptOf(body.operationId)).toBeUndefined();
    expect(await decisionsOf(scene.caseId)).toBe(0);
    expectOk(await previewCase(handler, scene.caseId, []));
  });
});
