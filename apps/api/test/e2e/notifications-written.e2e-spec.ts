// The notifications the card commands write (FR-25, System Design §4.7), on real PostgreSQL
// through the card routes: which command tells whom, that the actor is never told, that a refused
// or repeated command writes nothing, and that one change tells a person once. Nothing here reads
// an inbox: the rows are read back from `notifications`.
import {
  cardCommandResultSchema,
  successEnvelopeSchema,
  type CardCommandResult,
} from '@workaholyx/contracts';
import type { Response } from 'supertest';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { Prisma } from '../../src/generated/prisma/client';
import { recordNotifications } from '../../src/modules/notifications/notification-writer';
import { cardContextRef, insertBoard } from '../support/fixtures';
import {
  as,
  expectNoSecretLogged,
  fixtureClient,
  ownedWorkspace,
  recordSecret,
  setupGovernanceApp,
  testDb,
  uniqueBoardName,
  type WorkspaceActor,
  workspaceActorIn,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

const resultEnvelope = successEnvelopeSchema(cardCommandResultSchema);

interface Setup {
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly boardId: string;
  readonly owner: WorkspaceActor;
  readonly assignee: WorkspaceActor;
  readonly reviewer: WorkspaceActor;
  readonly review: boolean;
}

const makeEligible = (actor: WorkspaceActor) =>
  fixtureClient().query('UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1', [
    actor.workspaceEpisodeId,
  ]);

/** A workspace with an owner (eligible to review), an assignee and a reviewer, all members. */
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

function expectResult(response: Response): CardCommandResult {
  expect(response.status).toBe(200);
  return resultEnvelope.parse(response.body).data;
}

/** Creates a card as the owner; the reviewer is named only when the workspace requires review. */
async function newCard(
  s: Setup,
  assigneeUserId = s.assignee.userId,
  reviewerUserId: string | undefined = s.review ? s.reviewer.userId : undefined,
): Promise<string> {
  const response = await as(s.owner.token)
    .post(`/boards/${s.boardId}/cards`)
    .send({
      operationId: uuidv7(),
      title: recordSecret(`Card ${uuidv7()}`),
      assigneeUserId,
      ...(reviewerUserId === undefined ? {} : { reviewerUserId }),
    });
  return expectResult(response).cardId;
}

async function versionOf(cardId: string): Promise<number> {
  const [row] = await testDb().prisma.$queryRaw<{ version: number }[]>`
    SELECT version::integer AS version FROM cards WHERE id = ${cardId}::uuid`;
  if (row === undefined) throw new Error('No such card.');
  return row.version;
}

type Step = 'start' | 'submit' | 'complete' | 'begin-review' | 'request-revision' | 'approve';

/** Takes one FR-16 step as the holder of its assignment, at the card's current version. */
async function step(s: Setup, cardId: string, name: Step): Promise<Response> {
  const reviewStep = ['begin-review', 'request-revision', 'approve'].includes(name);
  const text =
    name === 'submit' || name === 'complete'
      ? { workSummary: recordSecret(`Summary ${uuidv7()}`) }
      : name === 'request-revision'
        ? { reason: recordSecret(`Revision ${uuidv7()}`) }
        : {};
  const actor = reviewStep ? s.reviewer : s.assignee;
  const expectedVersion = await versionOf(cardId);
  return as(actor.token)
    .post(`/cards/${cardId}/${name}`)
    .send({
      operationId: uuidv7(),
      expectedVersion,
      contextRef: await cardContextRef(fixtureClient(), actor.userId, cardId),
      ...text,
    });
}

async function walk(s: Setup, cardId: string, names: readonly Step[]): Promise<void> {
  for (const name of names) expectResult(await step(s, cardId, name));
}

interface Row {
  readonly eventType: string;
  readonly recipient: string;
  readonly actor: string | null;
  readonly changeType: string | null;
  readonly dedupeKey: string;
  readonly readAt: Date | null;
  readonly sameTime: boolean;
}

/**
 * The card's notifications in write order, each with the type of the change it points to. A row
 * with no change counts too: a notification that points to no change would be an extra one.
 */
async function notificationsOf(cardId: string): Promise<Row[]> {
  return testDb().prisma.$queryRaw<Row[]>`
    SELECT n.event_type::text AS "eventType", n.recipient_user_id AS recipient,
           n.actor_user_id AS actor, ch.change_type::text AS "changeType",
           n.dedupe_key AS "dedupeKey", n.read_at AS "readAt",
           COALESCE(n.created_at = ch.created_at, false) AS "sameTime"
      FROM notifications n LEFT JOIN card_changes ch ON ch.id = n.card_change_id
     WHERE n.card_id = ${cardId}::uuid
     ORDER BY n.created_at, n.id`;
}

const summary = (rows: readonly Row[]) =>
  rows.map(({ eventType, recipient }) => `${eventType}:${recipient}`).sort();

/** Every row was written at its change's own time, after the command's last lock (FR-25). */
const expectAtTheChange = (rows: readonly Row[]) => {
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.map((row) => row.sameTime)).toEqual(rows.map(() => true));
};

/** The assignment of `role` is held when its holder loses the access it needs (FR-20). */
const leave = (episodeId: string | null) =>
  fixtureClient().query(
    `UPDATE workspace_memberships SET status = 'ENDED', end_reason = 'LEFT', ended_at = now()
      WHERE id = $1`,
    [episodeId],
  );

const replace = async (s: Setup, cardId: string, newUserId: string, role = 'ASSIGNEE') =>
  as(s.owner.token)
    .post(`/cards/${cardId}/replace-assignment`)
    .send({
      operationId: uuidv7(),
      expectedVersion: 0,
      contextRef: await cardContextRef(fixtureClient(), s.owner.userId, cardId, { version: 0 }),
      role,
      newUserId,
    });

/** The notifications a command added: those past the count before it. */
async function added(cardId: string, before: number): Promise<Row[]> {
  return (await notificationsOf(cardId)).slice(before);
}

describe('creation (FR-25)', () => {
  it('create notifies the initial assignee and reviewer, once each, with references only', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const rows = await notificationsOf(cardId);
    expect(summary(rows)).toEqual(
      [`ASSIGNED:${s.assignee.userId}`, `ASSIGNED:${s.reviewer.userId}`].sort(),
    );
    for (const row of rows) {
      expect(row).toMatchObject({
        actor: s.owner.userId,
        changeType: 'CREATED',
        readAt: null,
        sameTime: true,
      });
    }
    // One change tells a person once; the key names the change, not the card.
    const [change] = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM card_changes WHERE card_id = ${cardId}::uuid AND change_type = 'CREATED'`;
    const key = `ASSIGNED:${change?.id ?? 'no change'}`;
    expect(rows.map((row) => row.dedupeKey)).toEqual([key, key]);
  });

  it('an owner who assigns themselves gets none', async () => {
    const s = await setup();
    const cardId = await newCard(s, s.owner.userId, s.reviewer.userId);
    expect(summary(await notificationsOf(cardId))).toEqual([`ASSIGNED:${s.reviewer.userId}`]);
    const lone = await setup(false);
    expect(await notificationsOf(await newCard(lone, lone.owner.userId))).toEqual([]);
  });
});

describe('replacement (FR-20)', () => {
  /** The assignee leaves, which holds the assignment until an owner replaces it. */
  async function held(s: Setup): Promise<string> {
    const cardId = await newCard(s);
    await leave(s.assignee.workspaceEpisodeId);
    return cardId;
  }

  it('replacement notifies only the new holder', async () => {
    const s = await setup();
    const cardId = await held(s);
    const next = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
    expectResult(await replace(s, cardId, next.userId));
    const rows = await added(cardId, 2);
    expect(summary(rows)).toEqual([`ASSIGNED:${next.userId}`]);
    expect(rows[0]).toMatchObject({ actor: s.owner.userId, changeType: 'ASSIGNMENT_REPLACED' });
    expectAtTheChange(rows);
  });

  it('replacement of the reviewer notifies only the new reviewer', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    // A reviewer who loses eligibility holds the reviewer assignment (FR-20).
    await fixtureClient().query(
      'UPDATE workspace_memberships SET reviewer_eligible = false WHERE id = $1',
      [s.reviewer.workspaceEpisodeId],
    );
    const next = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
    await makeEligible(next);
    expectResult(await replace(s, cardId, next.userId, 'REVIEWER'));
    const rows = await added(cardId, 2);
    expect(summary(rows)).toEqual([`ASSIGNED:${next.userId}`]);
    expect(rows[0]).toMatchObject({ actor: s.owner.userId, changeType: 'ASSIGNMENT_REPLACED' });
    expectAtTheChange(rows);
  });

  it('an owner who replaces with themselves tells no one', async () => {
    const s = await setup();
    const cardId = await held(s);
    expectResult(await replace(s, cardId, s.owner.userId));
    expect(await added(cardId, 2)).toEqual([]);
  });
});

describe('transitions (FR-16, FR-17, FR-19)', () => {
  it('submit and resubmit notify the reviewer twice, under two keys', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(s, cardId, ['start', 'submit', 'begin-review', 'request-revision', 'submit']);
    const rows = (await notificationsOf(cardId)).filter(
      (row) => row.eventType === 'SUBMITTED_FOR_REVIEW',
    );
    expect(summary(rows)).toEqual(Array(2).fill(`SUBMITTED_FOR_REVIEW:${s.reviewer.userId}`));
    expect(new Set(rows.map((row) => row.dedupeKey)).size).toBe(2);
    for (const row of rows) {
      expect(row).toMatchObject({ actor: s.assignee.userId, changeType: 'SUBMITTED' });
    }
    expectAtTheChange(rows);
  });

  it('revision and approval notify the assignee', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(s, cardId, ['start', 'submit', 'begin-review']);
    let before = (await notificationsOf(cardId)).length;
    expectResult(await step(s, cardId, 'request-revision'));
    let rows = await added(cardId, before);
    expect(summary(rows)).toEqual([`REVISION_REQUESTED:${s.assignee.userId}`]);
    expect(rows[0]).toMatchObject({ actor: s.reviewer.userId, changeType: 'REVISION_REQUESTED' });
    expectAtTheChange(rows);

    await walk(s, cardId, ['submit', 'begin-review']);
    before = (await notificationsOf(cardId)).length;
    expectResult(await step(s, cardId, 'approve'));
    rows = await added(cardId, before);
    expect(summary(rows)).toEqual([`APPROVED:${s.assignee.userId}`]);
    expect(rows[0]).toMatchObject({ actor: s.reviewer.userId, changeType: 'APPROVED' });
    expectAtTheChange(rows);
  });

  it('non-notifying paths write none', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const other = await newCard(s);
    let count = (await notificationsOf(cardId)).length;
    // Start, the start of a review, a comment and a reorder (FR-25: not events).
    expectResult(await step(s, cardId, 'start'));
    expect(await added(cardId, count)).toEqual([]);
    expectResult(await step(s, cardId, 'submit'));
    count = (await notificationsOf(cardId)).length;
    expectResult(await step(s, cardId, 'begin-review'));
    expect(await added(cardId, count)).toEqual([]);
    const comment = await as(s.assignee.token)
      .post(`/cards/${cardId}/comments`)
      .send({ operationId: uuidv7(), body: recordSecret(`Comment ${uuidv7()}`) });
    expect(comment.status).toBe(200);
    expect(await added(cardId, count)).toEqual([]);
    const [board] = await testDb().prisma.$queryRaw<{ revision: number }[]>`
      SELECT board_revision::integer AS revision FROM boards WHERE id = ${s.boardId}::uuid`;
    const third = await newCard(s);
    const thirdBefore = (await notificationsOf(third)).length;
    const moved = await as(s.owner.token)
      .post(`/cards/${third}/move`)
      .send({
        operationId: uuidv7(),
        boardRevision: (board?.revision ?? 0) + 1,
        previousCardId: null,
        nextCardId: other,
      });
    expect(moved.status).toBe(200);
    // The card that moved, and the one it moved before, are told nothing (FR-25).
    expect(await notificationsOf(third)).toHaveLength(thirdBefore);
    expect(await notificationsOf(other)).toHaveLength(2);

    // A completion without review: the workspace's other policy.
    const lone = await setup(false);
    const solo = await newCard(lone);
    count = (await notificationsOf(solo)).length;
    await walk(lone, solo, ['start', 'complete']);
    expect(await added(solo, count)).toEqual([]);
  });
});

describe('metadata edit (FR-15)', () => {
  const edit = async (s: Setup, cardId: string, body: object) =>
    as(s.owner.token)
      .patch(`/cards/${cardId}`)
      .send({
        operationId: uuidv7(),
        expectedVersion: 0,
        contextRef: await cardContextRef(fixtureClient(), s.owner.userId, cardId, { version: 0 }),
        ...body,
      });

  it('metadata edit notifies assignee and reviewer', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    expectResult(await edit(s, cardId, { title: recordSecret(`Edited ${uuidv7()}`) }));
    const rows = await added(cardId, 2);
    expect(summary(rows)).toEqual(
      [`CARD_INFO_CHANGED:${s.assignee.userId}`, `CARD_INFO_CHANGED:${s.reviewer.userId}`].sort(),
    );
    expect(rows[0]).toMatchObject({ actor: s.owner.userId, changeType: 'METADATA_EDITED' });
    expectAtTheChange(rows);
  });

  it('a metadata edit behind a replacement tells the new assignee, not the replaced one', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await leave(s.assignee.workspaceEpisodeId);
    const next = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
    expectResult(await replace(s, cardId, next.userId));
    // Sent from version 0, before the replacement was seen; it wrote no title, so it still applies
    // and tells the assignments the card has now (FR-25), not those at its base.
    expectResult(await edit(s, cardId, { title: recordSecret(`Edited ${uuidv7()}`) }));
    const rows = await added(cardId, 3);
    expect(summary(rows)).toEqual(
      [`CARD_INFO_CHANGED:${next.userId}`, `CARD_INFO_CHANGED:${s.reviewer.userId}`].sort(),
    );
    expectAtTheChange(rows);
  });

  it('metadata edit tells no owner who holds a role, and no one for a role nobody holds', async () => {
    const s = await setup();
    const cardId = await newCard(s, s.owner.userId, s.reviewer.userId);
    expectResult(await edit(s, cardId, { priority: 'HIGH' }));
    expect(summary(await added(cardId, 1))).toEqual([`CARD_INFO_CHANGED:${s.reviewer.userId}`]);
    const lone = await setup(false);
    const solo = await newCard(lone);
    expectResult(await edit(lone, solo, { priority: 'HIGH' }));
    expect(summary(await added(solo, 1))).toEqual([`CARD_INFO_CHANGED:${lone.assignee.userId}`]);
  });
});

describe('cancellation (FR-32)', () => {
  const cancel = async (s: Setup, cardId: string) =>
    as(s.owner.token)
      .post(`/cards/${cardId}/cancel`)
      .send({
        operationId: uuidv7(),
        expectedVersion: 0,
        contextRef: await cardContextRef(fixtureClient(), s.owner.userId, cardId, { version: 0 }),
        reason: recordSecret(`Reason ${uuidv7()}`),
      });

  it('cancel notifies assignee and reviewer', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    expectResult(await cancel(s, cardId));
    const rows = await added(cardId, 2);
    expect(summary(rows)).toEqual(
      [`CARD_CANCELLED:${s.assignee.userId}`, `CARD_CANCELLED:${s.reviewer.userId}`].sort(),
    );
    expect(rows[0]).toMatchObject({ actor: s.owner.userId, changeType: 'CANCELLED' });
    expectAtTheChange(rows);
  });

  const both = (s: Setup) =>
    [`CARD_CANCELLED:${s.assignee.userId}`, `CARD_CANCELLED:${s.reviewer.userId}`].sort();

  it('a held recipient still gets the row (FR-25: access that returns shows it again)', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await leave(s.assignee.workspaceEpisodeId);
    expectResult(await cancel(s, cardId));
    expect(summary(await added(cardId, 2))).toEqual(both(s));
  });

  it('a deactivated recipient and a removed one still get the row', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await fixtureClient().query(
      `UPDATE workspace_memberships SET status = 'DEACTIVATED', role = 'OWNER',
              deactivated_at = now() WHERE id = $1`,
      [s.assignee.workspaceEpisodeId],
    );
    await fixtureClient().query(
      `UPDATE workspace_memberships SET status = 'ENDED', end_reason = 'REMOVED', ended_at = now()
        WHERE id = $1`,
      [s.reviewer.workspaceEpisodeId],
    );
    expectResult(await cancel(s, cardId));
    expect(summary(await added(cardId, 2))).toEqual(both(s));
  });
});

describe('refusals and repeats', () => {
  it('refused commands write none', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const count = (await notificationsOf(cardId)).length;
    const operations: string[] = [];
    const send = async (response: Promise<Response>, operationId: string) => {
      operations.push(operationId);
      await response;
    };
    const ref = (actor: WorkspaceActor) =>
      cardContextRef(fixtureClient(), actor.userId, cardId, { version: 0 });
    let id = uuidv7();
    // FORBIDDEN: the reviewer does not hold the assignee's step.
    await send(
      as(s.reviewer.token)
        .post(`/cards/${cardId}/submit`)
        .send({
          operationId: id,
          expectedVersion: 0,
          contextRef: await ref(s.reviewer),
          workSummary: 'x',
        })
        .then((r) => r),
      id,
    );
    // CARD_TRANSITION_NOT_ALLOWED: nothing to approve in To Do.
    id = uuidv7();
    await send(
      as(s.reviewer.token)
        .post(`/cards/${cardId}/approve`)
        .send({ operationId: id, expectedVersion: 0, contextRef: await ref(s.reviewer) })
        .then((r) => r),
      id,
    );
    // CARD_UNCHANGED: the title it already has.
    id = uuidv7();
    const [card] = await testDb().prisma.$queryRaw<{ title: string }[]>`
      SELECT title FROM cards WHERE id = ${cardId}::uuid`;
    await send(
      as(s.owner.token)
        .patch(`/cards/${cardId}`)
        .send({
          operationId: id,
          expectedVersion: 0,
          contextRef: await ref(s.owner),
          title: card?.title,
        })
        .then((r) => r),
      id,
    );
    // The commands were refused and stored as such, and wrote nothing else.
    const { rows } = await fixtureClient().query<{ status: string }>(
      'SELECT status FROM operation_receipts WHERE id = ANY($1::uuid[])',
      [operations],
    );
    expect(rows.map((row) => row.status)).toEqual(['REJECTED', 'REJECTED', 'REJECTED']);
    expect(await added(cardId, count)).toEqual([]);
  });

  it('a duplicate after commit writes none', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const body = {
      operationId: uuidv7(),
      expectedVersion: 0,
      contextRef: await cardContextRef(fixtureClient(), s.assignee.userId, cardId, { version: 0 }),
    };
    const first = expectResult(
      await as(s.assignee.token).post(`/cards/${cardId}/start`).send(body),
    );
    const edit = {
      operationId: uuidv7(),
      expectedVersion: 1,
      contextRef: await cardContextRef(fixtureClient(), s.owner.userId, cardId, { version: 1 }),
      title: recordSecret(`Edited ${uuidv7()}`),
    };
    expectResult(await as(s.owner.token).patch(`/cards/${cardId}`).send(edit));
    const count = (await notificationsOf(cardId)).length;
    expect(count).toBe(4);
    expect(
      expectResult(await as(s.assignee.token).post(`/cards/${cardId}/start`).send(body)),
    ).toEqual(first);
    expect(expectResult(await as(s.owner.token).patch(`/cards/${cardId}`).send(edit))).toEqual({
      cardId,
      version: 2,
    });
    expect(await notificationsOf(cardId)).toHaveLength(count);
  });
});

describe('the dedupe key', () => {
  it('the dedupe key is the backstop: writing one change twice fails, never skips', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const [change] = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM card_changes WHERE card_id = ${cardId}::uuid AND change_type = 'CREATED'`;
    const again = () =>
      testDb().prisma.$transaction((tx) =>
        recordNotifications(tx, {
          eventType: 'ASSIGNED',
          cardId,
          cardChangeId: change?.id ?? '',
          actorUserId: s.owner.userId,
          recipientUserIds: [s.assignee.userId, s.assignee.userId, null, s.owner.userId],
          at: Prisma.sql`clock_timestamp()`,
        }),
      );
    // The command already wrote this change's rows: the writer must not pass over them quietly.
    await expect(again()).rejects.toThrow(/unique|duplicate|notifications_recipient/i);
    expect(await notificationsOf(cardId)).toHaveLength(2);
  });

  it('merges a repeated recipient and leaves out the actor and a role nobody holds', async () => {
    const s = await setup(false);
    const cardId = await newCard(s);
    const other = await newCard(s);
    const [change] = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM card_changes WHERE card_id = ${other}::uuid AND change_type = 'CREATED'`;
    await testDb().prisma.$transaction(async (tx) => {
      await tx.$executeRaw`DELETE FROM notifications WHERE card_id = ${other}::uuid`;
      await recordNotifications(tx, {
        eventType: 'ASSIGNED',
        cardId: other,
        cardChangeId: change?.id ?? '',
        actorUserId: s.owner.userId,
        recipientUserIds: [s.assignee.userId, s.assignee.userId, null, s.owner.userId],
        at: Prisma.sql`clock_timestamp()`,
      });
    });
    expect(summary(await notificationsOf(other))).toEqual([`ASSIGNED:${s.assignee.userId}`]);
    expect(await notificationsOf(cardId)).toHaveLength(1);
  });
});

describe('what a notification holds (ERD §2.7)', () => {
  it('holds references only, and no title or reason reaches a row or a log line', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(s, cardId, ['start', 'submit', 'begin-review', 'request-revision']);
    const columns = await testDb().prisma.$queryRaw<{ name: string }[]>`
      SELECT column_name AS name FROM information_schema.columns
       WHERE table_name = 'notifications' ORDER BY ordinal_position`;
    expect(columns.map((column) => column.name)).toEqual([
      'id',
      'recipient_user_id',
      'actor_user_id',
      'event_type',
      'card_id',
      'card_change_id',
      'dispute_case_id',
      'dedupe_key',
      'read_at',
      'created_at',
    ]);
    const [texts] = await testDb().prisma.$queryRaw<{ found: number }[]>`
      SELECT count(*)::integer AS found FROM notifications n
        JOIN cards c ON c.id = n.card_id
       WHERE n.card_id = ${cardId}::uuid AND n.dedupe_key LIKE '%' || c.title || '%'`;
    expect(texts?.found).toBe(0);
    expectNoSecretLogged();
  });
});
