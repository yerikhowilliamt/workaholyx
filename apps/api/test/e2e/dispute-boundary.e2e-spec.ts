// The registration boundary of a manual dispute (System Design §4.4, V-05) on real PostgreSQL: the
// time is sampled with `clock_timestamp()` after the card's gate is taken, and only a time before
// the close is timely. The window is moved by writing the change row (no clock is faked), and a
// barrier holds the gate across the close, with the wait shown in PostgreSQL.
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { requireDisputableTarget } from '../../src/modules/disputes/manual-disputes.service';
import { waitUntilBlocked } from '../support/barrier';
import {
  as,
  expectError,
  expectRecorded,
  fixtureClient,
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
import { cardContextRef, insertBoard, setChangeWindow } from '../support/fixtures';
import type { Response } from 'supertest';

jest.setTimeout(30_000);

setupGovernanceApp();

interface Scene {
  readonly assignee: WorkspaceActor;
  readonly reviewer: WorkspaceActor;
  readonly cardId: string;
  readonly targetId: string;
}

/** A card the assignee has started; the start is the change to dispute, at version 1. */
async function scene(): Promise<Scene> {
  const { organizationId, workspaceId, owner } = await ownedWorkspace();
  await fixtureClient().query(
    'UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1',
    [owner.workspaceEpisodeId],
  );
  const assignee = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  const reviewer = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  await fixtureClient().query(
    'UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1',
    [reviewer.workspaceEpisodeId],
  );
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
      reviewerUserId: reviewer.userId,
    });
  const cardId = (created.body as { data: { cardId: string } }).data.cardId;
  const operationId = uuidv7();
  const started = await as(assignee.token)
    .post(`/cards/${cardId}/start`)
    .send({
      operationId,
      expectedVersion: 0,
      contextRef: await cardContextRef(fixtureClient(), assignee.userId, cardId, { version: 0 }),
    });
  expect(started.status).toBe(200);
  const [target] = await testDb().prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM card_changes WHERE card_id = ${cardId}::uuid AND change_type = 'STARTED'`;
  if (target === undefined) throw new Error('The card has no start change.');
  return { assignee, reviewer, cardId, targetId: target.id };
}

const body = (targetId: string, operationId = uuidv7()) => ({
  operationId,
  targetChangeId: targetId,
  reason: recordSecret(`Reason ${uuidv7()}`),
  expectedOutcome: recordSecret(`Outcome ${uuidv7()}`),
});

const dispute = (actor: WorkspaceActor, s: Scene, sent: object): Promise<Response> =>
  // `.then` sends the request now: a supertest request is lazy, and a test that holds one
  // transaction at a barrier while it starts another needs both on the wire.
  as(actor.token)
    .post(`/cards/${s.cardId}/disputes`)
    .send(sent)
    .then((response) => response);

const dbClock = async (): Promise<string> => {
  const [row] = await testDb().prisma.$queryRaw<{ at: string }[]>`
    SELECT clock_timestamp()::text AS at`;
  return row?.at ?? '';
};

/** Writes the close of the target at `closesAt` (a SQL expression of the clock), the anchor verified. */
const closeAt = (targetId: string, closesAt: string, params: unknown[] = []) =>
  fixtureClient().query(
    `UPDATE card_changes SET dispute_closes_at = ${closesAt}, anchor_verified = true WHERE id = $1`,
    [targetId, ...params],
  );

const objectionCount = async (cardId: string): Promise<number> => {
  const [row] = await testDb().prisma.$queryRaw<{ n: number }[]>`
    SELECT count(*)::integer AS n FROM dispute_objections o JOIN dispute_cases d ON d.id = o.case_id
     WHERE d.card_id = ${cardId}::uuid`;
  return row?.n ?? -1;
};

describe('before, equal to and after the close (V-05)', () => {
  it('accepts a registration before the close and refuses one after it', async () => {
    const before = await scene();
    await setChangeWindow(fixtureClient(), before.targetId, {
      disputeClosesAt: new Date(Date.now() + 3_600_000),
      anchorVerified: true,
    });
    expectRecorded(await dispute(before.assignee, before, body(before.targetId)));

    const after = await scene();
    await setChangeWindow(fixtureClient(), after.targetId, {
      disputeClosesAt: new Date(Date.now() - 1_000),
      anchorVerified: true,
    });
    expectError(await dispute(after.assignee, after, body(after.targetId)), 'STALE_FINAL', 409);
    expect(await objectionCount(after.cardId)).toBe(0);
  });

  it('refuses a registration at exactly the close and accepts one a microsecond before it', async () => {
    const s = await scene();
    const registeredAt = await dbClock();
    const check = () =>
      requireDisputableTarget(testDb().prisma, s.cardId, s.targetId, registeredAt);

    await closeAt(s.targetId, '$2::timestamptz', [registeredAt]);
    await expect(check()).rejects.toMatchObject({ code: 'STALE_FINAL' });

    await closeAt(s.targetId, `$2::timestamptz + interval '1 microsecond'`, [registeredAt]);
    await expect(check()).resolves.toBeUndefined();
  });
});

describe('the gate held across the close (V-05)', () => {
  it('accepts a registration whose time is before the close and whose commit is after it, and a waiter whose transaction began before the close is refused', async () => {
    const s = await scene();
    // Long enough for the holder to sample its time inside the window, short enough that the
    // held transactions stay under Prisma's 5 s limit for an interactive transaction.
    await closeAt(s.targetId, `clock_timestamp() + interval '2 seconds'`);
    const [window] = await testDb().prisma.$queryRaw<{ closesAt: Date; text: string }[]>`
      SELECT dispute_closes_at AS "closesAt", dispute_closes_at::text AS text
        FROM card_changes WHERE id = ${s.targetId}::uuid`;
    if (window === undefined) throw new Error('No window.');

    const barrier = useBarrier();
    const held = barrier.checkpoint('dispute before COMMIT', 'beforeCommit', {
      label: 'card.dispute',
    });
    const holder = dispute(s.assignee, s, body(s.targetId));
    await held.reached;

    // The second participant's transaction begins before the close and waits for the card.
    const waiter = dispute(s.reviewer, s, body(s.targetId));
    const pid = await lockWaiterPid();
    const wait = await waitUntilBlocked(testDb().prisma, pid);
    expect(wait.waitEventType).toBe('Lock');
    const [began] = await testDb().prisma.$queryRaw<{ before: boolean }[]>`
      SELECT xact_start < ${window.text}::timestamptz AS before
        FROM pg_stat_activity WHERE pid = ${pid}`;
    expect(began?.before).toBe(true);

    // The close passes while the holder still holds the gate.
    for (;;) {
      const [now] = await testDb().prisma.$queryRaw<{ passed: boolean }[]>`
        SELECT clock_timestamp() > ${window.text}::timestamptz AS passed`;
      if (now?.passed === true) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    held.release();

    const answer = expectRecorded(await holder);
    expectError(await waiter, 'STALE_FINAL', 409);

    const [row] = await testDb().prisma.$queryRaw<
      { registeredAt: Date; committedAt: Date; closesAt: Date }[]
    >`
      SELECT o.registered_at AS "registeredAt",
             pg_xact_commit_timestamp(o.xmin) AS "committedAt",
             ch.dispute_closes_at AS "closesAt"
        FROM dispute_objections o JOIN card_changes ch ON ch.id = o.target_change_id
       WHERE o.id = ${answer.objectionId}::uuid`;
    expect(row).toBeDefined();
    if (row === undefined) return;
    expect(row.registeredAt.getTime()).toBeLessThan(row.closesAt.getTime());
    expect(row.committedAt.getTime()).toBeGreaterThan(row.closesAt.getTime());
    expect(await objectionCount(s.cardId)).toBe(1);
  });
});

describe('the time is sampled after the gate (§4.4)', () => {
  it('stores for a waiter a registration time after the holder released the gate', async () => {
    const s = await scene();
    await setChangeWindow(fixtureClient(), s.targetId, {
      disputeClosesAt: new Date(Date.now() + 3_600_000),
      anchorVerified: true,
    });
    const barrier = useBarrier();
    const held = barrier.checkpoint('dispute before COMMIT', 'beforeCommit', {
      label: 'card.dispute',
    });
    const holder = dispute(s.assignee, s, body(s.targetId));
    await held.reached;
    const waiter = dispute(s.reviewer, s, body(s.targetId));
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.waitEventType).toBe('Lock');
    // The database's own clock: the registration time is sampled there, and the clocks of Node and of
    // the database container differ by tens of milliseconds under load.
    const [clock] = await testDb().prisma.$queryRaw<{ now: Date }[]>`
      SELECT clock_timestamp() AS now`;
    const releasedAt = clock?.now.getTime() ?? Number.POSITIVE_INFINITY;
    held.release();

    const answers = [expectRecorded(await holder), expectRecorded(await waiter)];
    expect(new Set(answers.map((answer) => answer.caseId)).size).toBe(1);
    const [second] = await testDb().prisma.$queryRaw<{ registeredAt: Date }[]>`
      SELECT registered_at AS "registeredAt" FROM dispute_objections
       WHERE id = ${answers[1]?.objectionId ?? ''}::uuid`;
    expect(second?.registeredAt.getTime()).toBeGreaterThanOrEqual(releasedAt);
  });
});

describe('a registration that does not commit, and a duplicate (V-05)', () => {
  it('grants nothing when its transaction rolls back: the retry after the close is refused', async () => {
    const s = await scene();
    await setChangeWindow(fixtureClient(), s.targetId, {
      disputeClosesAt: new Date(Date.now() + 3_600_000),
      anchorVerified: true,
    });
    const sent = body(s.targetId);
    let failed = false;
    useTransactionHooks({
      beforeCommit: (event) => {
        if (event.label === 'card.dispute' && !failed) {
          failed = true;
          throw new Error('Fails on purpose.');
        }
      },
    });
    expectError(await dispute(s.assignee, s, sent), 'INTERNAL_ERROR', 500);
    expect(await objectionCount(s.cardId)).toBe(0);

    await setChangeWindow(fixtureClient(), s.targetId, {
      disputeClosesAt: new Date(Date.now() - 1_000),
      anchorVerified: true,
    });
    expectError(await dispute(s.assignee, s, sent), 'STALE_FINAL', 409);
    expect(await objectionCount(s.cardId)).toBe(0);
  });

  it('keeps its original time for a duplicate sent after the close', async () => {
    const s = await scene();
    await setChangeWindow(fixtureClient(), s.targetId, {
      disputeClosesAt: new Date(Date.now() + 3_600_000),
      anchorVerified: true,
    });
    const sent = body(s.targetId);
    const first = expectRecorded(await dispute(s.assignee, s, sent));
    const read = () =>
      testDb().prisma.$queryRaw<{ registeredAt: Date }[]>`
        SELECT registered_at AS "registeredAt" FROM dispute_objections
         WHERE id = ${first.objectionId}::uuid`;
    const [stored] = await read();

    await setChangeWindow(fixtureClient(), s.targetId, {
      disputeClosesAt: new Date(Date.now() - 1_000),
      anchorVerified: true,
    });
    expect(expectRecorded(await dispute(s.assignee, s, sent))).toEqual(first);
    expect(await read()).toEqual([stored]);
    expect(await objectionCount(s.cardId)).toBe(1);
  });
});
