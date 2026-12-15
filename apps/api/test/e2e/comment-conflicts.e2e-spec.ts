// Comment edit and delete against System Design §4.8.2 steps 3 to 5, through HTTP on real
// PostgreSQL (B10.3). A comment command is based on the comment's version and classified over the
// changes of that comment after its token's change sequence: two comments of a card never
// conflict; an edit and an edit, or an edit and a delete, of one comment do. A conflict with a
// change that can still be disputed is recorded as an objection of the card's case and answers 200
// DISPUTE_RECORDED; with a settled change it answers STALE_FINAL. A comment is never frozen by a
// case (FR-23). The command holds the board FOR SHARE, so a conflict runs it again with the board
// FOR UPDATE (case-intake.ts) and classifies it again from the start. Every comment text here is a
// recorded secret: none may reach a log line, a receipt or a notification.
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { RealtimePublisher } from '../../src/modules/realtime/realtime-publisher';
import {
  commentContextRef,
  insertBoard,
  insertDisputeCase,
  objectionOf,
  setChangeWindow,
} from '../support/fixtures';
import {
  appGet,
  as,
  expectCommentRecorded,
  expectError,
  expectNoSecretLogged,
  fixtureClient,
  logged,
  logMark,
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

jest.setTimeout(30_000);

setupGovernanceApp();

interface Setup {
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly boardId: string;
  readonly owner: WorkspaceActor;
  readonly otherOwner: WorkspaceActor;
  readonly assignee: WorkspaceActor;
  readonly reviewer: WorkspaceActor;
}

async function setup(): Promise<Setup> {
  const { organizationId, workspaceId, owner } = await ownedWorkspace();
  const otherOwner = await workspaceActorIn(workspaceId, organizationId, 'workspace owner');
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
  return { organizationId, workspaceId, boardId, owner, otherOwner, assignee, reviewer };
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

const text = (): string => recordSecret(`Comment ${uuidv7()}`);

async function commentOn(actor: WorkspaceActor, cardId: string, body = text()): Promise<string> {
  const response = await as(actor.token)
    .post(`/cards/${cardId}/comments`)
    .send({ operationId: uuidv7(), body });
  expect(response.status).toBe(200);
  return (response.body as { data: { commentId: string } }).data.commentId;
}

/** The token the author's comment page would hold now, or for an older comment version. */
const tokenFor = (actor: WorkspaceActor, commentId: string, version?: number) =>
  commentContextRef(
    fixtureClient(),
    actor.userId,
    commentId,
    version === undefined ? {} : { version },
  );

interface Sent {
  readonly operationId: string;
  readonly body: Record<string, unknown>;
}

/** An edit based on `version`, with the token `contextRef` (default: the one held now). */
async function editOf(
  actor: WorkspaceActor,
  commentId: string,
  version: number,
  options: { body?: string; contextRef?: string } = {},
): Promise<Sent> {
  const operationId = uuidv7();
  return {
    operationId,
    body: {
      operationId,
      expectedVersionNo: version,
      body: options.body ?? text(),
      contextRef: options.contextRef ?? (await tokenFor(actor, commentId, version)),
    },
  };
}

async function deleteOf(
  actor: WorkspaceActor,
  commentId: string,
  version: number,
  options: { contextRef?: string } = {},
): Promise<Sent> {
  const operationId = uuidv7();
  return {
    operationId,
    body: {
      operationId,
      expectedVersionNo: version,
      contextRef: options.contextRef ?? (await tokenFor(actor, commentId, version)),
    },
  };
}

const patch = (actor: WorkspaceActor, commentId: string, sent: Sent) =>
  as(actor.token)
    .patch(`/comments/${commentId}`)
    .send(sent.body)
    .then((response) => response);
const remove = (actor: WorkspaceActor, commentId: string, sent: Sent) =>
  as(actor.token)
    .post(`/comments/${commentId}/delete`)
    .send(sent.body)
    .then((response) => response);

/** Edits from the version the comment has now and expects it to apply. */
async function applyEdit(actor: WorkspaceActor, commentId: string): Promise<number> {
  const { versionNo } = await commentRow(commentId);
  const response = await patch(actor, commentId, await editOf(actor, commentId, versionNo));
  expect(response.status).toBe(200);
  expect((response.body as { code: string }).code).toBe('OK');
  return (response.body as { data: { versionNo: number } }).data.versionNo;
}

async function applyDelete(actor: WorkspaceActor, commentId: string): Promise<void> {
  const { versionNo } = await commentRow(commentId);
  const response = await remove(actor, commentId, await deleteOf(actor, commentId, versionNo));
  expect(response.status).toBe(200);
}

async function commentRow(
  commentId: string,
): Promise<{ versionNo: number; deleted: boolean; versions: number }> {
  const [row] = await testDb().prisma.$queryRaw<
    { versionNo: number; deleted: boolean; versions: number }[]
  >`
    SELECT c.current_version_no AS "versionNo", c.deleted_at IS NOT NULL AS deleted,
           (SELECT count(*)::integer FROM comment_versions v WHERE v.comment_id = c.id) AS versions
      FROM comments c WHERE c.id = ${commentId}::uuid`;
  if (row === undefined) throw new Error('No such comment.');
  return row;
}

interface ChangeRow {
  readonly id: string;
  readonly type: string;
  readonly finality: string;
}

async function changesOf(cardId: string): Promise<ChangeRow[]> {
  return testDb().prisma.$queryRaw<ChangeRow[]>`
    SELECT id, change_type::text AS type, finality::text AS finality
      FROM card_changes WHERE card_id = ${cardId}::uuid ORDER BY sequence`;
}

/** The newest change of the card that is of `type`. */
async function lastOf(cardId: string, type: string): Promise<ChangeRow> {
  const change = (await changesOf(cardId)).filter((row) => row.type === type).at(-1);
  if (change === undefined) throw new Error(`The card has no ${type} change.`);
  return change;
}

async function boardRevision(boardId: string): Promise<number> {
  const [row] = await testDb().prisma.$queryRaw<{ revision: number }[]>`
    SELECT board_revision::integer AS revision FROM boards WHERE id = ${boardId}::uuid`;
  return row?.revision ?? -1;
}

async function casesOf(
  cardId: string,
): Promise<{ id: string; origin: string; status: string; revision: number }[]> {
  return testDb().prisma.$queryRaw`
    SELECT id, origin::text AS origin, status::text AS status, case_revision::integer AS revision
      FROM dispute_cases WHERE card_id = ${cardId}::uuid ORDER BY created_at, id`;
}

async function objectionCount(cardId: string): Promise<number> {
  const [row] = await testDb().prisma.$queryRaw<{ count: number }[]>`
    SELECT count(*)::integer AS count FROM dispute_objections o
      JOIN dispute_cases d ON d.id = o.case_id WHERE d.card_id = ${cardId}::uuid`;
  return row?.count ?? -1;
}

async function receiptOf(operationId: string): Promise<Record<string, unknown> | undefined> {
  const [row] = await testDb().prisma.$queryRaw<Record<string, unknown>[]>`
    SELECT status::text AS status, outcome_code AS "outcomeCode", result_ref AS "resultRef"
      FROM operation_receipts WHERE id = ${operationId}::uuid`;
  return row;
}

/** Nothing a refused command may leave: no case, no objection. */
async function expectNoCase(cardId: string): Promise<void> {
  expect(await casesOf(cardId)).toEqual([]);
  expect(await objectionCount(cardId)).toBe(0);
}

// ---------------------------------------------------------------------------------------------

describe('step 3: the write set is the comment itself', () => {
  it('two comments of a card never conflict: an edit of one runs after an edit of the other', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const first = await commentOn(s.assignee, cardId);
    const second = await commentOn(s.assignee, cardId);
    const held = await tokenFor(s.assignee, first);
    await applyEdit(s.assignee, second);

    const sent = await editOf(s.assignee, first, 1, { contextRef: held });
    const response = await patch(s.assignee, first, sent);

    expect(response.status).toBe(200);
    expect((response.body as { code: string }).code).toBe('OK');
    expect(await commentRow(first)).toMatchObject({ versionNo: 2 });
    await expectNoCase(cardId);
  });
});

describe('step 4: a conflict with a change that can still be disputed is recorded', () => {
  it('records an edit from the first version after another edit, against that edit, with its text kept (V-03)', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    const view = await tokenFor(s.assignee, commentId);
    await applyEdit(s.assignee, commentId);
    const target = await lastOf(cardId, 'COMMENT_EDITED');
    const revision = await boardRevision(s.boardId);
    const before = await commentRow(commentId);

    const sent = await editOf(s.assignee, commentId, 1, { contextRef: view });
    const data = expectCommentRecorded(await patch(s.assignee, commentId, sent));

    expect(Object.keys(data).sort()).toEqual(['caseId', 'commentId', 'objectionId', 'versionNo']);
    expect(data).toMatchObject({ commentId, versionNo: 2 });
    expect(await objectionOf(fixtureClient(), data.objectionId)).toMatchObject({
      caseId: data.caseId,
      kind: 'CONFLICT_PROPOSAL',
      status: 'ACCEPTED',
      targetId: target.id,
      targetType: 'COMMENT_EDITED',
      targetFinality: 'UNDER_CASE',
      proposed: { command: 'comment.edit', expectedVersionNo: 1, body: sent.body.body },
    });
    expect(await casesOf(cardId)).toEqual([
      { id: data.caseId, origin: 'AUTOMATIC_CONFLICT', status: 'OPEN', revision: 0 },
    ]);
    // The comment and its changes are as they were; the open case advances the board revision.
    expect(await commentRow(commentId)).toEqual(before);
    expect((await changesOf(cardId)).filter((row) => row.type === 'COMMENT_EDITED')).toHaveLength(
      1,
    );
    expect(await boardRevision(s.boardId)).toBe(revision + 1);
    expect(await receiptOf(sent.operationId)).toMatchObject({
      status: 'DISPUTE_RECORDED',
      outcomeCode: 'DISPUTE_RECORDED',
      resultRef: data,
    });
  });

  it('records a delete after an edit, and an edit after a delete, which leaves the version as it was', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const first = await commentOn(s.assignee, cardId);
    const second = await commentOn(s.assignee, cardId);
    const editView = await tokenFor(s.assignee, first);
    const deleteView = await tokenFor(s.assignee, second);
    await applyEdit(s.assignee, first);
    await applyDelete(s.assignee, second);

    const afterEdit = expectCommentRecorded(
      await remove(
        s.assignee,
        first,
        await deleteOf(s.assignee, first, 1, { contextRef: editView }),
      ),
    );
    expect(await objectionOf(fixtureClient(), afterEdit.objectionId)).toMatchObject({
      targetType: 'COMMENT_EDITED',
    });
    // The delete did not raise the version, so the edit's own version number still matches.
    expect(await commentRow(second)).toMatchObject({ versionNo: 1, deleted: true });
    const afterDelete = expectCommentRecorded(
      await patch(
        s.assignee,
        second,
        await editOf(s.assignee, second, 1, { contextRef: deleteView }),
      ),
    );
    expect(afterDelete).toMatchObject({ commentId: second, versionNo: 1 });
    expect(await objectionOf(fixtureClient(), afterDelete.objectionId)).toMatchObject({
      targetType: 'COMMENT_DELETED',
      proposed: { command: 'comment.edit', expectedVersionNo: 1 },
    });
  });

  it('targets the earliest overlapping change that can still be disputed', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    const view = await tokenFor(s.assignee, commentId);
    await applyEdit(s.assignee, commentId);
    const earliest = await lastOf(cardId, 'COMMENT_EDITED');
    await applyEdit(s.assignee, commentId);

    const data = expectCommentRecorded(
      await patch(
        s.assignee,
        commentId,
        await editOf(s.assignee, commentId, 1, { contextRef: view }),
      ),
    );

    expect(await objectionOf(fixtureClient(), data.objectionId)).toMatchObject({
      targetId: earliest.id,
    });
  });

  it('joins the open case of the card: its revision advances, the board revision does not', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    const view = await tokenFor(s.assignee, commentId);
    await applyEdit(s.assignee, commentId);
    const first = expectCommentRecorded(
      await patch(
        s.assignee,
        commentId,
        await editOf(s.assignee, commentId, 1, { contextRef: view }),
      ),
    );
    const revision = await boardRevision(s.boardId);

    const second = expectCommentRecorded(
      await remove(
        s.assignee,
        commentId,
        await deleteOf(s.assignee, commentId, 1, { contextRef: view }),
      ),
    );

    expect(second.caseId).toBe(first.caseId);
    expect(await casesOf(cardId)).toEqual([expect.objectContaining({ revision: 1 })]);
    expect(await objectionCount(cardId)).toBe(2);
    expect(await boardRevision(s.boardId)).toBe(revision);
  });

  it('is never frozen by a case: a comment edit that does not conflict, and a new comment, still run', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    const other = await commentOn(s.assignee, cardId);
    const view = await tokenFor(s.assignee, commentId);
    await applyEdit(s.assignee, commentId);
    expectCommentRecorded(
      await patch(
        s.assignee,
        commentId,
        await editOf(s.assignee, commentId, 1, { contextRef: view }),
      ),
    );
    expect(await casesOf(cardId)).toHaveLength(1);

    expect(await applyEdit(s.assignee, other)).toBe(2);
    await commentOn(s.reviewer, cardId);
  });

  it('the owners are told, the proposer never; nothing about the comment text leaves the database', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    const view = await tokenFor(s.assignee, commentId);
    await applyEdit(s.assignee, commentId);
    const sent = await editOf(s.assignee, commentId, 1, { contextRef: view });
    const mark = logMark();
    const spy = jest.spyOn(appGet(RealtimePublisher), 'publish');
    expectCommentRecorded(await patch(s.assignee, commentId, sent));

    const told = await testDb().prisma.$queryRaw<
      { event: string; to: string; changeId: string | null }[]
    >`
      SELECT event_type::text AS event, recipient_user_id AS "to", card_change_id AS "changeId"
        FROM notifications
       WHERE card_id = ${cardId}::uuid AND event_type IN ('CONFLICT_WARNING', 'CONFLICT_DETECTED')`;
    expect(told.map(({ event, to }) => `${event}:${to}`).sort()).toEqual(
      [`CONFLICT_DETECTED:${s.owner.userId}`, `CONFLICT_DETECTED:${s.otherOwner.userId}`].sort(),
    );
    const scopes = spy.mock.calls.flatMap(([signals]) => signals.map(({ scope }) => scope));
    expect([...new Set(scopes)].sort()).toEqual(['board', 'card', 'notifications']);
    spy.mockRestore();
    expect(logged('card.command', mark)).toMatchObject([
      {
        command: 'comment.edit',
        status: 'DISPUTE_RECORDED',
        code: 'DISPUTE_RECORDED',
        cardId,
        commentId,
        operationId: sent.operationId,
      },
    ]);
    const stored = await testDb().prisma.$queryRaw<{ found: number }[]>`
      SELECT count(*)::integer AS found FROM operation_receipts
       WHERE result_ref::text LIKE ${`%${String(sent.body.body)}%`}`;
    expect(stored[0]?.found).toBe(0);
  });
});

describe('step 5: a settled change answers STALE_FINAL', () => {
  it.each([
    ['final', { finality: 'FINAL' as const }],
    ['resolved', { finality: 'RESOLVED' as const }],
    ['superseded', { finality: 'SUPERSEDED' as const }],
    [
      'closed with a verified anchor',
      { disputeClosesAt: new Date(Date.now() - 60_000), anchorVerified: true },
    ],
  ])('a delete after an edit that is %s: STALE_FINAL, stored, no case', async (_, window) => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    const view = await tokenFor(s.assignee, commentId);
    await applyEdit(s.assignee, commentId);
    await setChangeWindow(fixtureClient(), (await lastOf(cardId, 'COMMENT_EDITED')).id, window);

    const sent = await deleteOf(s.assignee, commentId, 1, { contextRef: view });
    expectError(await remove(s.assignee, commentId, sent), 'STALE_FINAL', 409);

    expect(await receiptOf(sent.operationId)).toMatchObject({
      status: 'REJECTED',
      outcomeCode: 'STALE_FINAL',
    });
    await expectNoCase(cardId);
    expect(await commentRow(commentId)).toMatchObject({ deleted: false });
  });

  it('an unverified anchor past its provisional time still records (ADR-0005)', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    const view = await tokenFor(s.assignee, commentId);
    await applyEdit(s.assignee, commentId);
    await setChangeWindow(fixtureClient(), (await lastOf(cardId, 'COMMENT_EDITED')).id, {
      disputeClosesAt: new Date(Date.now() - 60_000),
      anchorVerified: false,
    });

    expectCommentRecorded(
      await remove(
        s.assignee,
        commentId,
        await deleteOf(s.assignee, commentId, 1, { contextRef: view }),
      ),
    );
  });
});

describe('what is judged before a conflict, and what is a refusal of its own', () => {
  it('a caller who may not edit the comment keeps their 403, with a stale context, and nothing is recorded', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    const view = await tokenFor(s.reviewer, commentId);
    await applyEdit(s.assignee, commentId);

    expectError(
      await patch(
        s.reviewer,
        commentId,
        await editOf(s.reviewer, commentId, 1, { contextRef: view }),
      ),
      'FORBIDDEN',
      403,
    );
    await expectNoCase(cardId);
  });

  it('an archived board answers BOARD_ARCHIVED before a conflict is recorded', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    const view = await tokenFor(s.assignee, commentId);
    await applyEdit(s.assignee, commentId);
    await fixtureClient().query(
      `UPDATE boards SET status = 'ARCHIVED', archived_at = now(), archived_by_user_id = $2
        WHERE id = $1`,
      [s.boardId, s.owner.userId],
    );

    expectError(
      await patch(
        s.assignee,
        commentId,
        await editOf(s.assignee, commentId, 1, { contextRef: view }),
      ),
      'BOARD_ARCHIVED',
      409,
    );
    await expectNoCase(cardId);
  });

  it('an edit that changes nothing at its base and now is COMMENT_UNCHANGED, never a conflict', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const original = text();
    const commentId = await commentOn(s.assignee, cardId, original);
    const view = await tokenFor(s.assignee, commentId);
    await applyEdit(s.assignee, commentId);
    // Back to the first text in a third version: the sender's view and the comment now agree.
    const back = await editOf(s.assignee, commentId, 2, { body: original });
    expect((await patch(s.assignee, commentId, back)).status).toBe(200);

    const sent = await editOf(s.assignee, commentId, 1, { body: original, contextRef: view });
    expectError(await patch(s.assignee, commentId, sent), 'COMMENT_UNCHANGED', 409);
    await expectNoCase(cardId);

    // The same view with another text is a conflict.
    expectCommentRecorded(
      await patch(
        s.assignee,
        commentId,
        await editOf(s.assignee, commentId, 1, { contextRef: view }),
      ),
    );
  });

  it('a version the comment never had, and a deleted comment at its own version, stay STALE_REFRESH', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    const never = await editOf(s.assignee, commentId, 4, {
      contextRef: await tokenFor(s.assignee, commentId, 4),
    });
    expectError(await patch(s.assignee, commentId, never), 'STALE_REFRESH', 409);
    await applyDelete(s.assignee, commentId);
    expectError(
      await patch(s.assignee, commentId, await editOf(s.assignee, commentId, 1)),
      'STALE_REFRESH',
      409,
    );
    await expectNoCase(cardId);
  });
});

describe('the objection chain: a conflict runs again with the board FOR UPDATE', () => {
  it('classifies again from the start: a change committed between the two attempts is seen by the second', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    const view = await tokenFor(s.assignee, commentId);
    await applyEdit(s.assignee, commentId);
    const firstEdit = await lastOf(cardId, 'COMMENT_EDITED');

    const barrier = useBarrier();
    // The first attempt takes the board FOR SHARE and passes; the second is held before its lock.
    const firstAttempt = barrier.checkpoint('first attempt', 'beforeLock', {
      label: 'comment.delete',
      level: 'board',
    });
    const secondAttempt = barrier.checkpoint('second attempt', 'beforeLock', {
      label: 'comment.delete',
      level: 'board',
    });
    firstAttempt.release();
    const sent = await deleteOf(s.assignee, commentId, 1, { contextRef: view });
    const pending = remove(s.assignee, commentId, sent);
    expect((await secondAttempt.reached).mode).toBe('UPDATE');

    // Between the attempts: another edit commits, and the one the first attempt found settles.
    await applyEdit(s.assignee, commentId);
    const lastEdit = await lastOf(cardId, 'COMMENT_EDITED');
    expect(lastEdit.id).not.toBe(firstEdit.id);
    await setChangeWindow(fixtureClient(), firstEdit.id, { finality: 'FINAL' });
    secondAttempt.release();

    const data = expectCommentRecorded(await pending);

    // Read again under the new locks: the version after the second edit, and the change still
    // disputable (the first one settled) as the target.
    expect(data.versionNo).toBe(3);
    expect(await objectionOf(fixtureClient(), data.objectionId)).toMatchObject({
      targetId: lastEdit.id,
    });
    expect(await objectionCount(cardId)).toBe(1);
    const [receipts] = await testDb().prisma.$queryRaw<{ count: number }[]>`
      SELECT count(*)::integer AS count FROM operation_receipts
       WHERE id = ${sent.operationId}::uuid`;
    expect(receipts?.count).toBe(1);
  });

  it('leaves no case, objection, notification or receipt when the second attempt fails', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    const view = await tokenFor(s.assignee, commentId);
    await applyEdit(s.assignee, commentId);
    const revision = await boardRevision(s.boardId);
    useTransactionHooks({
      beforeCommit: (event) => {
        if (event.label === 'comment.edit') throw new Error('Fails on purpose.');
      },
    });
    const spy = jest.spyOn(appGet(RealtimePublisher), 'publish');
    const sent = await editOf(s.assignee, commentId, 1, { contextRef: view });

    expectError(await patch(s.assignee, commentId, sent), 'INTERNAL_ERROR', 500);

    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    await expectNoCase(cardId);
    expect(await receiptOf(sent.operationId)).toBeUndefined();
    expect((await lastOf(cardId, 'COMMENT_EDITED')).finality).toBe('OPEN');
    expect(await boardRevision(s.boardId)).toBe(revision);
  });

  it('replays the stored answer for the same request: one objection, no signal', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    const view = await tokenFor(s.assignee, commentId);
    await applyEdit(s.assignee, commentId);
    const sent = await editOf(s.assignee, commentId, 1, { contextRef: view });
    const first = expectCommentRecorded(await patch(s.assignee, commentId, sent));
    const spy = jest.spyOn(appGet(RealtimePublisher), 'publish');

    expect(expectCommentRecorded(await patch(s.assignee, commentId, sent))).toEqual(first);

    expect(await objectionCount(cardId)).toBe(1);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('a case closed by a decision later: the stored answer is still the recorded one', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    const view = await tokenFor(s.assignee, commentId);
    await applyEdit(s.assignee, commentId);
    const sent = await editOf(s.assignee, commentId, 1, { contextRef: view });
    const first = expectCommentRecorded(await patch(s.assignee, commentId, sent));
    await fixtureClient().query(
      `UPDATE dispute_cases SET status = 'CLOSED', closed_at = now() WHERE id = $1`,
      [first.caseId],
    );

    expect(expectCommentRecorded(await patch(s.assignee, commentId, sent))).toEqual(first);
  });
});

describe('a case that exists already', () => {
  it('a conflicting command joins a case made by another path, and a second case is never made', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    const view = await tokenFor(s.assignee, commentId);
    await applyEdit(s.assignee, commentId);
    const made = await insertDisputeCase(fixtureClient(), { cardId });

    const data = expectCommentRecorded(
      await patch(
        s.assignee,
        commentId,
        await editOf(s.assignee, commentId, 1, { contextRef: view }),
      ),
    );

    expect(data.caseId).toBe(made.caseId);
    expect(await casesOf(cardId)).toHaveLength(1);
  });
});

it('no recorded secret reached a log line', () => {
  expectNoSecretLogged();
});
