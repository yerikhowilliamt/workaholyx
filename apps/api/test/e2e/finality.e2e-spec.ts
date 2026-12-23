// The window anchor and the finalizer (System Design 4.4, 4.8.1, 5.4.3; V-05, V-16) on real
// PostgreSQL. The handlers run against the harness database: a window is moved by writing the
// change row, never by a faked clock, and a barrier holds a transaction where an interleaving
// matters, with the wait shown in PostgreSQL. The grace is overridden to 0 s, so a commit held
// for any time passes it: no test waits for a clock.
import { CONFIGURED_VALUES } from '../../src/common/config/configured-values';
import { runInTransaction } from '../../src/common/database/transaction';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import {
  ApiLogger,
  createJsonLogger,
  WORKER_SERVICE,
} from '../../src/common/logging/logger.module';
import { Prisma, type JobType } from '../../src/generated/prisma/client';
import { enqueueAnchorJob } from '../../src/modules/cards/card-changes';
import {
  createFinalizeChangeWindowHandler,
  FINALIZE_CODE,
} from '../../src/modules/jobs/finalize-change-window.handler';
import {
  cleanRetainedFileJob,
  enqueueJob,
  finalizeChangeWindowJob,
} from '../../src/modules/jobs/job-queue';
import {
  type ClaimedJob,
  JOB_RUNNER_DEFAULTS,
  JobRunner,
  type JobResult,
} from '../../src/modules/jobs/job-runner';
import {
  createVerifyChangeAnchorHandler,
  VERIFY_ANCHOR_CODE,
} from '../../src/modules/jobs/verify-change-anchor.handler';
import { waitUntilBlocked } from '../support/barrier';
import {
  as,
  expectRecorded,
  fixtureClient,
  lockWaiterPid,
  ownedWorkspace,
  recordSecret,
  setupGovernanceApp,
  testDb,
  uniqueBoardName,
  useBarrier,
  workspaceActorIn,
} from '../support/governance-app';
import {
  cardContextRef,
  insertAttachment,
  insertBoard,
  insertCard,
  insertCardChange,
  insertCardDeletionRequest,
  insertDisputeCase,
  insertDisputeDecision,
  insertFinishedCard,
  setChangeWindow,
} from '../support/fixtures';
import type { Response } from 'supertest';

jest.setTimeout(60_000);

setupGovernanceApp({ values: { ...CONFIGURED_VALUES, windowAnchorGraceSeconds: 0 } });

// The jobs of an earlier test (a command enqueues an anchor job) must not be claimed by a later one.
beforeEach(async () => {
  await fixtureClient().query('DELETE FROM jobs');
});

const verify = () => createVerifyChangeAnchorHandler({ prisma: testDb().prisma });
const finalize = () => createFinalizeChangeWindowHandler({ prisma: testDb().prisma });

const claimed = (type: JobType, payload: unknown): ClaimedJob => ({
  id: uuidv7(),
  type,
  payload,
  attempts: 1,
  maxAttempts: 8,
  leaseGeneration: 1n,
});
const runVerify = (changeId: string, cardId: string): Promise<JobResult> =>
  verify()(claimed('VERIFY_CHANGE_ANCHOR', { changeId, cardId }));
const runFinalize = (changeId: string, cardId: string): Promise<JobResult> =>
  finalize()(claimed('FINALIZE_CHANGE_WINDOW', { changeId, cardId }));

interface ChangeRow {
  readonly finality: string;
  readonly anchorVerified: boolean;
  readonly finalized: boolean;
  /** `dispute_closes_at` as PostgreSQL prints it: a JavaScript date would drop microseconds. */
  readonly closesText: string;
}

const changeOf = async (changeId: string): Promise<ChangeRow> => {
  const [row] = await testDb().prisma.$queryRaw<ChangeRow[]>`
    SELECT finality::text AS finality, anchor_verified AS "anchorVerified",
           finalized_at IS NOT NULL AS finalized, dispute_closes_at::text AS "closesText"
      FROM card_changes WHERE id = ${changeId}::uuid`;
  if (row === undefined) throw new Error('No such change.');
  return row;
};

/** Writes the window of a change: its close as a SQL expression of the clock, the anchor flag. */
const setWindow = (changeId: string, closesAt: string, verified: boolean) =>
  fixtureClient().query(
    `UPDATE card_changes
        SET persisted_at = (${closesAt}) - interval '168 hours',
            dispute_closes_at = ${closesAt}, anchor_verified = $2
      WHERE id = $1`,
    [changeId, verified],
  );

const jobsOf = (type: JobType) =>
  testDb().prisma.$queryRaw<
    { status: string; key: string; payload: Record<string, string>; runAfter: Date }[]
  >`
    SELECT status::text AS status, idempotency_key AS key, payload, run_after AS "runAfter"
      FROM jobs WHERE type = ${type}::job_type ORDER BY created_at, id`;

const boardRevision = async (boardId: string): Promise<number> => {
  const [row] = await testDb().prisma.$queryRaw<{ revision: bigint }[]>`
    SELECT board_revision AS revision FROM boards WHERE id = ${boardId}::uuid`;
  return Number(row?.revision);
};

/** A card of the fixtures with its `CREATED` change, which the tests use as the change to judge. */
async function plainCard() {
  const { cardId, changeId } = await insertCard(fixtureClient());
  const [board] = await testDb().prisma.$queryRaw<{ boardId: string }[]>`
    SELECT board_id AS "boardId" FROM cards WHERE id = ${cardId}::uuid`;
  return { cardId, changeId, boardId: board?.boardId ?? '' };
}

/** A workspace with a card the assignee has not started yet, and the actors. */
async function cardOfFreshWorkspace() {
  const { organizationId, workspaceId, owner } = await ownedWorkspace();
  await fixtureClient().query(
    'UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1',
    [owner.workspaceEpisodeId],
  );
  const assignee = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  const boardId = await insertBoard(fixtureClient(), {
    workspaceId,
    createdByUserId: owner.userId,
    name: uniqueBoardName(),
  });
  const created = await as(owner.token)
    .post(`/boards/${boardId}/cards`)
    .send({
      operationId: uuidv7(),
      title: recordSecret(`Card ${uuidv7()}`),
      assigneeUserId: assignee.userId,
      reviewerUserId: owner.userId,
    });
  expect(created.status).toBe(200);
  return { assignee, cardId: (created.body as { data: { cardId: string } }).data.cardId };
}

describe('anchor verification (V-16)', () => {
  it('extends the window of a change whose commit was held past the grace', async () => {
    const { assignee, cardId } = await cardOfFreshWorkspace();
    const barrier = useBarrier();
    const held = barrier.checkpoint('start before COMMIT', 'beforeCommit', { label: 'card.start' });
    const sent: Promise<Response> = as(assignee.token)
      .post(`/cards/${cardId}/start`)
      .send({
        operationId: uuidv7(),
        expectedVersion: 0,
        contextRef: await cardContextRef(fixtureClient(), assignee.userId, cardId, { version: 0 }),
      })
      .then((response) => response);
    // The provisional anchor is sampled by now, the commit is still ahead.
    await held.reached;
    held.release();
    expect((await sent).status).toBe(200);

    const [start] = await testDb().prisma.$queryRaw<{ id: string; committed: string }[]>`
      SELECT id, pg_xact_commit_timestamp(xmin)::text AS committed
        FROM card_changes WHERE card_id = ${cardId}::uuid AND change_type = 'STARTED'`;
    if (start === undefined) throw new Error('The card has no start change.');
    const before = await changeOf(start.id);
    expect(before.anchorVerified).toBe(false);
    // The provisional deadline (grace 0) is the sampled time plus 168 h: earlier than the commit's.
    const [late] = await testDb().prisma.$queryRaw<{ later: boolean }[]>`
      SELECT pg_xact_commit_timestamp(xmin) + interval '168 hours' > dispute_closes_at AS later
        FROM card_changes WHERE id = ${start.id}::uuid`;
    expect(late?.later).toBe(true);

    expect(await runVerify(start.id, cardId)).toEqual({ outcome: 'succeeded' });

    const after = await changeOf(start.id);
    expect(after.anchorVerified).toBe(true);
    const [exact] = await testDb().prisma.$queryRaw<{ exact: boolean }[]>`
      SELECT dispute_closes_at = ${start.committed}::timestamptz + interval '168 hours' AS exact
        FROM card_changes WHERE id = ${start.id}::uuid`;
    expect(exact?.exact).toBe(true);
  });

  it('never moves the deadline earlier', async () => {
    const { cardId, changeId } = await plainCard();
    await setWindow(changeId, `now() + interval '200 days'`, false);
    const before = await changeOf(changeId);

    expect(await runVerify(changeId, cardId)).toEqual({ outcome: 'succeeded' });

    expect(await changeOf(changeId)).toEqual({ ...before, anchorVerified: true });
  });

  it('changes nothing on a second run and enqueues the finalizer once', async () => {
    const { cardId, changeId } = await plainCard();
    // A deadline earlier than commit + 168 h, so the first run extends it.
    await setWindow(changeId, `now() + interval '167 hours'`, false);
    await runVerify(changeId, cardId);
    const first = await changeOf(changeId);
    expect(first.anchorVerified).toBe(true);

    expect(await runVerify(changeId, cardId)).toEqual({ outcome: 'succeeded' });

    expect(await changeOf(changeId)).toEqual(first);
    expect(await jobsOf('FINALIZE_CHANGE_WINDOW')).toHaveLength(1);
  });

  it('enqueues the finalizer for the verified deadline', async () => {
    const { cardId, changeId } = await plainCard();
    await setWindow(changeId, `now() + interval '167 hours'`, false);
    await runVerify(changeId, cardId);

    const [job] = await testDb().prisma.$queryRaw<
      { key: string; payload: Record<string, string>; due: boolean; status: string }[]
    >`
      SELECT j.idempotency_key AS key, j.payload, j.status::text AS status,
             j.run_after > c.dispute_closes_at AS due
        FROM jobs j, card_changes c
       WHERE j.type = 'FINALIZE_CHANGE_WINDOW' AND c.id = ${changeId}::uuid`;
    expect(job).toMatchObject({ status: 'PENDING', payload: { changeId, cardId }, due: true });
    expect(job?.key.startsWith(`FINALIZE_CHANGE_WINDOW:${changeId}:`)).toBe(true);
  });

  it('retries with a fixed code when the commit time is unknown', async () => {
    const { cardId, changeId } = await plainCard();
    await setWindow(changeId, `now() + interval '167 hours'`, false);
    // A row whose commit time PostgreSQL no longer holds (a transaction older than its commit
    // timestamp log, as after a restore) cannot be made on purpose: VACUUM FREEZE leaves the
    // log. The fault is injected into the handler's one read of the commit time instead.
    const noCommitTime = createVerifyChangeAnchorHandler({
      prisma: testDb().prisma,
      commitTime: Prisma.sql`NULL::timestamptz`,
    });
    const before = await changeOf(changeId);

    expect(await noCommitTime(claimed('VERIFY_CHANGE_ANCHOR', { changeId, cardId }))).toEqual({
      outcome: 'retry',
      code: VERIFY_ANCHOR_CODE.COMMIT_TIME_MISSING,
    });

    expect(await changeOf(changeId)).toEqual(before);
    expect(await jobsOf('FINALIZE_CHANGE_WINDOW')).toEqual([]);
  });

  // System Design 4.8.3 "Board revision": the outcome's `finalAt` and a pending deletion's
  // `earliestDeletionAt` are summary fields, so a later deadline on either advances the revision.
  describe('the board revision', () => {
    const boardOf = async (cardId: string): Promise<string> => {
      const [row] = await testDb().prisma.$queryRaw<{ boardId: string }[]>`
        SELECT board_id AS "boardId" FROM cards WHERE id = ${cardId}::uuid`;
      return row?.boardId ?? '';
    };
    const outcomeCard = async (outcome: 'OPEN' | 'UNDER_CASE' = 'OPEN') => {
      const { workspaceId, owner } = await ownedWorkspace();
      const boardId = await insertBoard(fixtureClient(), {
        workspaceId,
        createdByUserId: owner.userId,
        name: uniqueBoardName(),
      });
      const { cardId, outcomeChangeId } = await insertFinishedCard(fixtureClient(), {
        boardId,
        workspaceId,
        userId: owner.userId,
        outcome,
      });
      return { cardId, changeId: outcomeChangeId, boardId };
    };
    const deletionCard = async (status: 'PENDING' | 'PURGE_AUTHORIZED') => {
      const { cardId, changeId } = await insertCardDeletionRequest(fixtureClient(), { status });
      return { cardId, changeId, boardId: await boardOf(cardId) };
    };
    const decisionOn = async (cardId: string): Promise<string> => {
      const { caseId } = await insertDisputeCase(fixtureClient(), {
        cardId,
        status: 'CLOSED',
        closedAt: new Date(),
      });
      return (await insertDisputeDecision(fixtureClient(), { caseId })).decisionId;
    };
    const createdChange = async () => {
      const { cardId, changeId, boardId } = await plainCard();
      return { cardId, changeId, boardId };
    };

    it.each([
      ['the outcome', () => outcomeCard()],
      // finalAt is shown whatever the outcome's finality, so a case does not hide the extension.
      ['an outcome under a case', () => outcomeCard('UNDER_CASE')],
      ['a pending deletion request', () => deletionCard('PENDING')],
      ['an authorized deletion request', () => deletionCard('PURGE_AUTHORIZED')],
    ] as const)('advances once when the anchor moves the deadline of %s', async (_, scene) => {
      const { cardId, changeId, boardId } = await scene();
      // A deadline earlier than commit + 168 h, so the run extends it.
      await setWindow(changeId, `now() + interval '167 hours'`, false);
      const start = await boardRevision(boardId);

      expect(await runVerify(changeId, cardId)).toEqual({ outcome: 'succeeded' });
      expect(await boardRevision(boardId)).toBe(start + 1);

      // A second run moves nothing, so the revision stays.
      expect(await runVerify(changeId, cardId)).toEqual({ outcome: 'succeeded' });
      expect(await boardRevision(boardId)).toBe(start + 1);
    });

    it('keeps the revision when the anchor leaves the outcome deadline where it was', async () => {
      const { cardId, changeId, boardId } = await outcomeCard();
      await setWindow(changeId, `now() + interval '200 days'`, false);
      const start = await boardRevision(boardId);

      expect(await runVerify(changeId, cardId)).toEqual({ outcome: 'succeeded' });

      expect((await changeOf(changeId)).anchorVerified).toBe(true);
      expect(await boardRevision(boardId)).toBe(start);
    });

    it.each([
      ['a change that is no summary field', createdChange],
      [
        'a rejected deletion request',
        async () => {
          const found = await deletionCard('PENDING');
          // Rejected by a decision (ERD 5.2 needs one): only the status matters to the handler.
          await fixtureClient().query(
            `UPDATE card_deletion_requests SET status = 'REJECTED',
                    rejected_by_decision_id = $2 WHERE change_id = $1`,
            [found.changeId, await decisionOn(found.cardId)],
          );
          return found;
        },
      ],
    ] as const)('keeps the revision when the anchor extends %s', async (_, scene) => {
      const { cardId, changeId, boardId } = await scene();
      await setWindow(changeId, `now() + interval '167 hours'`, false);
      const before = await changeOf(changeId);
      const start = await boardRevision(boardId);

      expect(await runVerify(changeId, cardId)).toEqual({ outcome: 'succeeded' });

      const [moved] = await testDb().prisma.$queryRaw<{ later: boolean }[]>`
        SELECT dispute_closes_at > ${before.closesText}::timestamptz AS later
          FROM card_changes WHERE id = ${changeId}::uuid`;
      expect(moved?.later).toBe(true);
      expect(await boardRevision(boardId)).toBe(start);
    });
  });

  it('answers a malformed payload dead and treats a vanished change or card as done', async () => {
    const { cardId, changeId } = await plainCard();
    const payloads = [
      {},
      { changeId },
      { changeId, cardId, extra: uuidv7() },
      { changeId: 'not-a-uuid', cardId },
      null,
    ];
    for (const payload of payloads) {
      expect(await verify()(claimed('VERIFY_CHANGE_ANCHOR', payload))).toEqual({
        outcome: 'dead',
        code: VERIFY_ANCHOR_CODE.PAYLOAD_INVALID,
      });
      expect(await finalize()(claimed('FINALIZE_CHANGE_WINDOW', payload))).toEqual({
        outcome: 'dead',
        code: FINALIZE_CODE.PAYLOAD_INVALID,
      });
    }
    expect(await runVerify(uuidv7(), cardId)).toEqual({ outcome: 'succeeded' });
    expect(await runFinalize(uuidv7(), cardId)).toEqual({ outcome: 'succeeded' });
    expect(await runVerify(changeId, uuidv7())).toEqual({ outcome: 'succeeded' });
    expect(await runFinalize(changeId, uuidv7())).toEqual({ outcome: 'succeeded' });
  });
});

describe('the finalizer', () => {
  it('makes a verified change whose window has closed FINAL', async () => {
    const { cardId, changeId } = await plainCard();
    await setWindow(changeId, `now() - interval '1 second'`, true);

    expect(await runFinalize(changeId, cardId)).toEqual({ outcome: 'succeeded' });

    expect(await changeOf(changeId)).toMatchObject({ finality: 'FINAL', finalized: true });
  });

  it('leaves a change with an unverified anchor OPEN', async () => {
    const { cardId, changeId } = await plainCard();
    await setWindow(changeId, `now() - interval '1 second'`, false);

    expect(await runFinalize(changeId, cardId)).toEqual({ outcome: 'succeeded' });

    expect(await changeOf(changeId)).toMatchObject({ finality: 'OPEN', finalized: false });
  });

  it.each(['UNDER_CASE', 'RESOLVED', 'SUPERSEDED'] as const)(
    'leaves a %s change as it is, and enqueues no cleanup for it',
    async (finality) => {
      // A removal of a file: a change that is finalized would enqueue its cleanup.
      const { cardId, removalId: changeId } = await removedFile();
      if (finality === 'SUPERSEDED') {
        const next = await insertCardChange(fixtureClient(), { cardId });
        await fixtureClient().query(
          `UPDATE card_changes SET finality = 'SUPERSEDED', superseded_by_change_id = $2
            WHERE id = $1`,
          [changeId, next],
        );
      } else {
        await setChangeWindow(fixtureClient(), changeId, { finality });
      }
      const before = await changeOf(changeId);

      expect(await runFinalize(changeId, cardId)).toEqual({ outcome: 'succeeded' });

      expect(await changeOf(changeId)).toEqual(before);
      expect(await jobsOf('CLEAN_RETAINED_FILE')).toEqual([]);
    },
  );

  it('schedules a change that is not yet due for its deadline and leaves it OPEN', async () => {
    const { cardId, changeId } = await plainCard();
    await setWindow(changeId, `now() + interval '1 hour'`, true);

    expect(await runFinalize(changeId, cardId)).toEqual({ outcome: 'succeeded' });

    expect(await changeOf(changeId)).toMatchObject({ finality: 'OPEN' });
    const [job] = await jobsOf('FINALIZE_CHANGE_WINDOW');
    expect(job).toMatchObject({ status: 'PENDING', payload: { changeId, cardId } });
    // The job waits for this change's own deadline, and its key carries that deadline.
    const [row] = await testDb().prisma.$queryRaw<{ closesAt: Date }[]>`
      SELECT dispute_closes_at AS "closesAt" FROM card_changes WHERE id = ${changeId}::uuid`;
    const closesMs = row?.closesAt.getTime() ?? Number.NaN;
    expect(job?.runAfter.getTime()).toBe(closesMs + 1);
    expect(job?.key).toBe(`FINALIZE_CHANGE_WINDOW:${changeId}:${String(closesMs)}`);
    // The same deadline again finds its job: the answer is a retry, not a lost schedule.
    expect(await runFinalize(changeId, cardId)).toEqual({
      outcome: 'retry',
      code: FINALIZE_CODE.NOT_DUE,
    });
    expect(await jobsOf('FINALIZE_CHANGE_WINDOW')).toHaveLength(1);
  });

  it('advances the board revision only when the change is the outcome of the card', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    const boardId = await insertBoard(fixtureClient(), {
      workspaceId,
      createdByUserId: owner.userId,
      name: uniqueBoardName(),
    });
    const cardId = uuidv7();
    const outcomeId = uuidv7();
    const client = fixtureClient();
    // A CANCELLED card and its outcome change commit together (ERD 5.2).
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO cards (id, board_id, workspace_id, title, status, column_position,
         assignee_user_id, created_by_user_id, outcome_change_id, updated_at)
       VALUES ($1, $2, $3, 'Card', 'CANCELLED', 1, $4, $4, $5, now())`,
      [cardId, boardId, workspaceId, owner.userId, outcomeId],
    );
    const createdId = await insertCardChange(client, {
      cardId,
      sequence: 1,
      actorUserId: owner.userId,
    });
    await insertCardChange(client, {
      id: outcomeId,
      cardId,
      sequence: 2,
      changeType: 'CANCELLED',
      actorUserId: owner.userId,
      fromStatus: 'TO_DO',
      toStatus: 'CANCELLED',
      reason: 'Fixture reason',
    });
    await client.query('COMMIT');
    await setWindow(createdId, `now() - interval '1 second'`, true);
    await setWindow(outcomeId, `now() - interval '1 second'`, true);
    const start = await boardRevision(boardId);

    await runFinalize(createdId, cardId);
    expect(await boardRevision(boardId)).toBe(start);

    await runFinalize(outcomeId, cardId);
    expect(await boardRevision(boardId)).toBe(start + 1);
    expect(await changeOf(outcomeId)).toMatchObject({ finality: 'FINAL' });
  });

  it('enqueues the retained-file cleanup only for a removal on a card with no open case', async () => {
    const withoutCase = await removedFile();
    const withCase = await removedFile();
    await insertDisputeCase(fixtureClient(), { cardId: withCase.cardId });

    await runFinalize(withoutCase.removalId, withoutCase.cardId);
    await runFinalize(withCase.removalId, withCase.cardId);

    expect(await changeOf(withoutCase.removalId)).toMatchObject({ finality: 'FINAL' });
    expect(await changeOf(withCase.removalId)).toMatchObject({ finality: 'FINAL' });
    const cleanups = await jobsOf('CLEAN_RETAINED_FILE');
    expect(cleanups).toHaveLength(1);
    expect(cleanups[0]).toMatchObject({
      status: 'PENDING',
      // The key names the removal change; a case closure enqueues its own.
      key: `CLEAN_RETAINED_FILE:${withoutCase.attachmentId}:${withoutCase.removalId}`,
      payload: { attachmentId: withoutCase.attachmentId, cardId: withoutCase.cardId },
    });
    // This runner has no handler for it: it claims nothing of that type.
    expect(await runner().runOnce()).toBe(0);
    expect((await jobsOf('CLEAN_RETAINED_FILE'))[0]?.status).toBe('PENDING');
  });

  async function removedFile() {
    const { cardId } = await insertCard(fixtureClient());
    const { attachmentId, removedChangeId } = await insertAttachment(fixtureClient(), {
      cardId,
      state: 'REMOVED',
      withRemoval: true,
    });
    const removalId = removedChangeId ?? '';
    await setWindow(removalId, `now() - interval '1 second'`, true);
    return { cardId, removalId, attachmentId };
  }
});

describe('the gate (V-05)', () => {
  it('waits for a registration in flight and then leaves the change it disputed', async () => {
    const { assignee, cardId } = await cardOfFreshWorkspace();
    const started = await as(assignee.token)
      .post(`/cards/${cardId}/start`)
      .send({
        operationId: uuidv7(),
        expectedVersion: 0,
        contextRef: await cardContextRef(fixtureClient(), assignee.userId, cardId, { version: 0 }),
      });
    expect(started.status).toBe(200);
    const [target] = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM card_changes WHERE card_id = ${cardId}::uuid AND change_type = 'STARTED'`;
    if (target === undefined) throw new Error('The card has no start change.');
    // Long enough for the registration to sample its time inside the window, short enough that
    // the held transactions stay under Prisma's 5 s limit for an interactive transaction.
    await setWindow(target.id, `clock_timestamp() + interval '2 seconds'`, true);
    const [window] = await testDb().prisma.$queryRaw<{ text: string }[]>`
      SELECT dispute_closes_at::text AS text FROM card_changes WHERE id = ${target.id}::uuid`;

    const barrier = useBarrier();
    const held = barrier.checkpoint('dispute before COMMIT', 'beforeCommit', {
      label: 'card.dispute',
    });
    const registration: Promise<Response> = as(assignee.token)
      .post(`/cards/${cardId}/disputes`)
      .send({
        operationId: uuidv7(),
        targetChangeId: target.id,
        reason: recordSecret(`Reason ${uuidv7()}`),
        expectedOutcome: recordSecret(`Outcome ${uuidv7()}`),
      })
      .then((response) => response);
    await held.reached;

    const finalizing = runFinalize(target.id, cardId);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.waitEventType).toBe('Lock');

    // The close passes while the registration still holds the gate.
    for (;;) {
      const [now] = await testDb().prisma.$queryRaw<{ passed: boolean }[]>`
        SELECT clock_timestamp() > ${window?.text}::timestamptz AS passed`;
      if (now?.passed === true) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    held.release();

    expectRecorded(await registration);
    expect(await finalizing).toEqual({ outcome: 'succeeded' });
    expect(await changeOf(target.id)).toMatchObject({ finality: 'UNDER_CASE', finalized: false });
  });
});

/** A runner of the two real window handlers only, built as the worker builds its runner. */
function runner(): JobRunner {
  const logger = new ApiLogger(createJsonLogger({ write: () => undefined }, WORKER_SERVICE));
  return new JobRunner(
    testDb().prisma,
    { current: () => 'ready' },
    { VERIFY_CHANGE_ANCHOR: verify(), FINALIZE_CHANGE_WINDOW: finalize() },
    { ...JOB_RUNNER_DEFAULTS, logger },
  );
}

describe('the anchor backlog the worker left pending before it handled this type', () => {
  it('drains through the handlers and leaves the types without a handler untouched', async () => {
    // One at a time: the fixture client runs one statement at a time.
    const changes: Awaited<ReturnType<typeof plainCard>>[] = [];
    for (let n = 0; n < 12; n += 1) changes.push(await plainCard());
    await runInTransaction(testDb().prisma, async ({ tx }) => {
      for (const { cardId, changeId } of changes) await enqueueAnchorJob(tx, changeId, cardId);
      await enqueueJob(tx, cleanRetainedFileJob(uuidv7(), changes[0]?.cardId ?? '', uuidv7()));
      // A window that closed by the database's clock, which decides when a job is due: this
      // process's clock may be ahead of it.
      const [clock] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
      await enqueueJob(
        tx,
        finalizeChangeWindowJob(
          uuidv7(),
          uuidv7(),
          new Date((clock?.now ?? new Date()).getTime() - 1),
        ),
      );
    });

    const claimedPerRun: number[] = [];
    for (let run = 0; run < 10; run += 1) {
      const count = await runner().runOnce();
      if (count === 0) break;
      claimedPerRun.push(count);
    }

    // Twelve anchor jobs and the finalizer of an unknown change, in batches of at most five.
    expect(claimedPerRun.reduce((sum, n) => sum + n, 0)).toBe(13);
    expect(Math.max(...claimedPerRun)).toBe(JOB_RUNNER_DEFAULTS.batchSize);
    const anchors = await jobsOf('VERIFY_CHANGE_ANCHOR');
    expect(anchors).toHaveLength(12);
    expect(anchors.every((job) => job.status === 'SUCCEEDED')).toBe(true);
    expect((await jobsOf('CLEAN_RETAINED_FILE')).map((job) => job.status)).toEqual(['PENDING']);
    // The twelve verified changes each got a finalizer for a deadline a week away.
    const finalizers = (await jobsOf('FINALIZE_CHANGE_WINDOW')).filter(
      (job) => job.status === 'PENDING',
    );
    expect(finalizers).toHaveLength(12);
    for (const { changeId } of changes) {
      expect(await changeOf(changeId)).toMatchObject({ anchorVerified: true, finality: 'OPEN' });
    }
  });
});
