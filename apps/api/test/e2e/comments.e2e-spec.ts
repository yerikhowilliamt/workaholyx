// Comments through HTTP on real PostgreSQL (FR-23, FR-20, AC-05, AC-27, AC-28): create, edit and
// delete, the comment page and the version page. A comment may be added by an effective Workspace
// Owner and by the card's assignee or reviewer, held or not, in any card status; only its author
// edits or deletes it, while still allowed to comment. A creation records no card change; an edit
// or a delete is a COMMENT_EDITED or COMMENT_DELETED change with its anchor job that keeps the
// card version and the board revision (D-22). An edit or a delete names the comment version it
// was based on; a version the comment never had answers STALE_REFRESH, and a command based on an
// older one overlaps the later changes of that comment: it is recorded as an objection (System
// Design §4.8.2 step 4, comment-conflicts.e2e-spec.ts). Every comment text
// here is a recorded secret: none may reach a log line, a receipt or a job.
import {
  cardHistoryItemSchema,
  commentCommandResultSchema,
  commentItemSchema,
  commentVersionItemSchema,
  type ErrorCode,
  paginatedEnvelopeSchema,
  successEnvelopeSchema,
} from '@workaholyx/contracts';
import type { Response, Test } from 'supertest';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { waitUntilBlocked } from '../support/barrier';
import { CARD_PATHS } from '../support/card-paths';
import { cardContextRef, commentContextRef, insertBoard, objectionOf } from '../support/fixtures';
import {
  account,
  api,
  as,
  expectCommentRecorded,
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
  verifierOf,
  WARN,
  WORKSPACE_ACTOR_STATES,
  type WorkspaceActor,
  type WorkspaceActorState,
  workspaceActorIn,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

const resultEnvelope = successEnvelopeSchema(commentCommandResultSchema);
const commentPage = paginatedEnvelopeSchema(commentItemSchema);
const versionPage = paginatedEnvelopeSchema(commentVersionItemSchema);
const historyPage = paginatedEnvelopeSchema(cardHistoryItemSchema);

interface Setup {
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly boardId: string;
  /** An effective Workspace Owner, assigned to nothing. */
  readonly owner: WorkspaceActor;
  readonly assignee: WorkspaceActor;
  readonly reviewer: WorkspaceActor;
}

const makeEligible = (actor: WorkspaceActor, eligible = true) =>
  fixtureClient().query('UPDATE workspace_memberships SET reviewer_eligible = $2 WHERE id = $1', [
    actor.workspaceEpisodeId,
    eligible,
  ]);

async function setup(): Promise<Setup> {
  const { organizationId, workspaceId, owner } = await ownedWorkspace();
  const assignee = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  const reviewer = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  await makeEligible(reviewer);
  const boardId = await insertBoard(fixtureClient(), {
    workspaceId,
    createdByUserId: owner.userId,
    name: uniqueBoardName(),
  });
  return { organizationId, workspaceId, boardId, owner, assignee, reviewer };
}

/** A card of the owner, assigned to the assignee and reviewed by the reviewer. */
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

function expectResult(response: Response): { commentId: string; versionNo: number } {
  expect(response.status).toBe(200);
  const parsed = resultEnvelope.parse(response.body);
  expect(parsed).toMatchObject({ errors: null, code: 'OK', status: 200 });
  return parsed.data;
}

const text = (): string => recordSecret(`Comment ${uuidv7()}`);

const create = (token: string, cardId: string, body: object) =>
  as(token).post(`/cards/${cardId}/comments`).send(body);
const userOf = async (token: string): Promise<string> => {
  const { rows } = await fixtureClient().query<{ userId: string }>(
    'SELECT user_id AS "userId" FROM sessions WHERE token_verifier = $1',
    [verifierOf(token)],
  );
  return rows[0]?.userId ?? '';
};

/**
 * A card token for the user behind the session `token`, based on `version` (default the current
 * one): the server refuses a token issued to another user or for another version than the body's.
 */
const cardRef = async (token: string, cardId: string, version?: number) =>
  cardContextRef(
    fixtureClient(),
    await userOf(token),
    cardId,
    version === undefined ? {} : { version },
  );

// A retry of a command must carry the token of its first send, as a client resending the same
// request does: a fresh token is a different request body, which the receipt refuses.
const sentRefs = new Map<string, string>();

/** Sends `body` with the comment token of the sender, based on the body's `expectedVersionNo`. */
async function commentCommand(
  send: (body: object) => Test,
  token: string,
  commentId: string,
  body: { operationId?: string; expectedVersionNo?: number },
): Promise<Response> {
  const key = `${token}:${body.operationId ?? ''}`;
  const version = body.expectedVersionNo;
  const contextRef =
    sentRefs.get(key) ??
    (await commentContextRef(
      fixtureClient(),
      await userOf(token),
      commentId,
      version === undefined || version < 1 ? {} : { version },
    ));
  sentRefs.set(key, contextRef);
  return send({ ...body, contextRef });
}

const edit = (token: string, commentId: string, body: object) =>
  commentCommand(
    (sent) => as(token).patch(`/comments/${commentId}`).send(sent),
    token,
    commentId,
    body,
  );
const remove = (token: string, commentId: string, body: object) =>
  commentCommand(
    (sent) => as(token).post(`/comments/${commentId}/delete`).send(sent),
    token,
    commentId,
    body,
  );

const createBody = (body = text()) => ({ operationId: uuidv7(), body });
const editBody = (expectedVersionNo: number, body = text()) => ({
  operationId: uuidv7(),
  expectedVersionNo,
  body,
});
const deleteBody = (expectedVersionNo: number) => ({ operationId: uuidv7(), expectedVersionNo });

/** The author edits the comment from version 1 to 2, then deletes it at version 2. */
async function editThenDelete(author: WorkspaceActor, commentId: string): Promise<void> {
  expect(expectResult(await edit(author.token, commentId, editBody(1))).versionNo).toBe(2);
  expect(expectResult(await remove(author.token, commentId, deleteBody(2))).versionNo).toBe(2);
  expect(await commentRow(commentId)).toMatchObject({ currentVersionNo: 2, deleted: true });
}

/** A comment the actor adds through the route; returns its ID. */
async function commentOn(actor: WorkspaceActor, cardId: string, body = text()): Promise<string> {
  return expectResult(await create(actor.token, cardId, createBody(body))).commentId;
}

async function cardRow(cardId: string): Promise<{ version: number; status: string }> {
  const [row] = await testDb().prisma.$queryRaw<{ version: number; status: string }[]>`
    SELECT version::integer AS version, status::text AS status FROM cards WHERE id = ${cardId}::uuid`;
  if (row === undefined) throw new Error('No such card.');
  return row;
}

async function boardRevision(boardId: string): Promise<number | undefined> {
  const [row] = await testDb().prisma.$queryRaw<{ revision: number }[]>`
    SELECT board_revision::integer AS revision FROM boards WHERE id = ${boardId}::uuid`;
  return row?.revision;
}

interface ChangeRow {
  readonly id: string;
  readonly type: string;
  readonly actor: string;
  readonly commentId: string | null;
  readonly commentVersionId: string | null;
  readonly base: number;
  readonly result: number;
  readonly window: number;
}

async function changesOf(cardId: string): Promise<ChangeRow[]> {
  return testDb().prisma.$queryRaw<ChangeRow[]>`
    SELECT id, change_type::text AS type, actor_user_id AS actor, comment_id AS "commentId",
           comment_version_id AS "commentVersionId", base_card_version::integer AS base,
           resulting_card_version::integer AS result,
           extract(epoch FROM dispute_closes_at - persisted_at)::integer AS window
      FROM card_changes WHERE card_id = ${cardId}::uuid ORDER BY sequence`;
}

async function jobsOf(cardId: string): Promise<{ payload: unknown }[]> {
  return testDb().prisma.$queryRaw`
    SELECT payload FROM jobs WHERE payload ->> 'cardId' = ${cardId} ORDER BY created_at`;
}

interface CommentState {
  readonly currentVersionNo: number;
  readonly deleted: boolean;
  readonly versions: { id: string; versionNo: number; body: string }[];
}

async function commentRow(commentId: string): Promise<CommentState | undefined> {
  const [row] = await testDb().prisma.$queryRaw<CommentState[]>`
    SELECT c.current_version_no AS "currentVersionNo", c.deleted_at IS NOT NULL AS deleted,
           (SELECT jsonb_agg(jsonb_build_object('id', v.id, 'versionNo', v.version_no,
                                                'body', v.body) ORDER BY v.version_no)
              FROM comment_versions v WHERE v.comment_id = c.id) AS versions
      FROM comments c WHERE c.id = ${commentId}::uuid`;
  return row;
}

async function commentCount(cardId: string): Promise<number> {
  const [row] = await testDb().prisma.$queryRaw<{ count: number }[]>`
    SELECT count(*)::integer AS count FROM comments WHERE card_id = ${cardId}::uuid`;
  return row?.count ?? -1;
}

/** Everything a refused or unauthorized command must leave as it was. */
async function stateOf(s: Setup, cardId: string): Promise<unknown> {
  const [comments] = await testDb().prisma.$queryRaw<{ rows: unknown }[]>`
    SELECT jsonb_agg(jsonb_build_object('id', c.id, 'v', c.current_version_no,
                                        'deleted', c.deleted_at) ORDER BY c.id) AS rows
      FROM comments c WHERE c.card_id = ${cardId}::uuid`;
  const [versions] = await testDb().prisma.$queryRaw<{ count: number }[]>`
    SELECT count(*)::integer AS count FROM comment_versions v JOIN comments c ON c.id = v.comment_id
     WHERE c.card_id = ${cardId}::uuid`;
  return {
    card: await cardRow(cardId),
    changes: await changesOf(cardId),
    revision: await boardRevision(s.boardId),
    jobs: (await jobsOf(cardId)).length,
    comments: comments?.rows,
    versions: versions?.count,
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

type Step = 'start' | 'submit' | 'begin-review' | 'approve';

/** Takes FR-16 steps in order, each by the holder of its assignment, at the current version. */
async function walk(s: Setup, cardId: string, steps: readonly Step[]): Promise<void> {
  for (const step of steps) {
    const { version } = await cardRow(cardId);
    const actor = step === 'begin-review' || step === 'approve' ? s.reviewer : s.assignee;
    const extra = step === 'submit' ? { workSummary: recordSecret(`Summary ${uuidv7()}`) } : {};
    const response = await as(actor.token)
      .post(`/cards/${cardId}/${step}`)
      .send({
        operationId: uuidv7(),
        expectedVersion: version,
        contextRef: await cardRef(actor.token, cardId, version),
        ...extra,
      });
    expect(response.status).toBe(200);
  }
}

const setEpisode = (actor: WorkspaceActor, status: 'ACTIVE' | 'DEACTIVATED') =>
  fixtureClient().query(
    status === 'ACTIVE'
      ? `UPDATE workspace_memberships SET status = 'ACTIVE', deactivated_at = NULL WHERE id = $1`
      : `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now()
          WHERE id = $1`,
    [actor.workspaceEpisodeId],
  );

describe('adding a comment (FR-23)', () => {
  it.each(['owner', 'assignee', 'reviewer'] as const)(
    'the %s adds one: version 1, no card change, the card version and board revision kept',
    async (who) => {
      const s = await setup();
      const cardId = await newCard(s);
      const before = { card: await cardRow(cardId), revision: await boardRevision(s.boardId) };
      const changes = await changesOf(cardId);
      const jobs = (await jobsOf(cardId)).length;
      const body = text();
      const request = createBody(`  ${body}\n`);
      const { commentId, versionNo } = expectResult(await create(s[who].token, cardId, request));
      expect(versionNo).toBe(1);
      expect(await commentRow(commentId)).toEqual({
        currentVersionNo: 1,
        deleted: false,
        versions: [{ id: expect.any(String) as string, versionNo: 1, body }],
      });
      expect({ card: await cardRow(cardId), revision: await boardRevision(s.boardId) }).toEqual(
        before,
      );
      expect(await changesOf(cardId)).toEqual(changes);
      expect((await jobsOf(cardId)).length).toBe(jobs);
      expect(await receiptOf(request.operationId)).toEqual({
        actorUserId: s[who].userId,
        commandType: 'comment.create',
        targetType: 'card',
        targetId: cardId,
        cardId,
        status: 'APPLIED',
        outcomeCode: 'OK',
        resultRef: { commentId, versionNo: 1 },
      });
    },
  );

  it('a held card: its assignee and a reviewer who lost eligibility still comment, edit and delete (FR-20)', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await makeEligible(s.reviewer, false);
    const detail = await as(s.owner.token).get(`/cards/${cardId}`);
    expect((detail.body as { data: { heldRoles: string[] } }).data.heldRoles).toEqual(['REVIEWER']);
    const byAssignee = await commentOn(s.assignee, cardId);
    const byReviewer = await commentOn(s.reviewer, cardId);
    expect(await commentCount(cardId)).toBe(2);
    await editThenDelete(s.assignee, byAssignee);
    await editThenDelete(s.reviewer, byReviewer);
  });

  it('a card in any status takes comments, edits and deletes: done and cancelled included (AC-28)', async () => {
    const s = await setup();
    const done = await newCard(s);
    await walk(s, done, ['start', 'submit', 'begin-review', 'approve']);
    expect((await cardRow(done)).status).toBe('DONE');
    await editThenDelete(s.assignee, await commentOn(s.assignee, done));
    const cancelled = await newCard(s);
    const cancel = await as(s.owner.token)
      .post(`/cards/${cancelled}/cancel`)
      .send({
        operationId: uuidv7(),
        expectedVersion: 0,
        contextRef: await cardRef(s.owner.token, cancelled, 0),
        reason: recordSecret(`R ${uuidv7()}`),
      });
    expect(cancel.status).toBe(200);
    await editThenDelete(s.reviewer, await commentOn(s.reviewer, cancelled));
    await editThenDelete(s.owner, await commentOn(s.owner, cancelled));
  });

  it('two comments of one card are independent: both stay, in creation order', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const first = await commentOn(s.assignee, cardId);
    const second = await commentOn(s.assignee, cardId);
    const page = commentPage.parse((await as(s.owner.token).get(`/cards/${cardId}/comments`)).body);
    expect(page.data.map((item) => item.id)).toEqual([first, second]);
  });

  it('refuses a blank, an overlong or a missing body and an unknown field with 400, storing nothing', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    for (const [request, fields] of [
      [createBody(' \n '), ['body.body']],
      [createBody('x'.repeat(5_001)), ['body.body']],
      [{ operationId: uuidv7() }, ['body.body']],
      [{ ...createBody(), cardId }, ['body.cardId']],
    ] as const) {
      expectFields(await create(s.assignee.token, cardId, request), [...fields]);
      expect(await receiptOf(request.operationId)).toBeUndefined();
    }
    expect(await commentCount(cardId)).toBe(0);
  });
});

describe('editing and deleting a comment (FR-23)', () => {
  it('the author edits: version n + 1, one COMMENT_EDITED change with its version, one anchor job', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    const before = { card: await cardRow(cardId), revision: await boardRevision(s.boardId) };
    const body = text();
    const request = editBody(1, body);
    expect(expectResult(await edit(s.assignee.token, commentId, request))).toEqual({
      commentId,
      versionNo: 2,
    });
    const comment = await commentRow(commentId);
    expect(comment?.currentVersionNo).toBe(2);
    expect(comment?.versions.map(({ versionNo, body: b }) => ({ versionNo, b }))).toEqual([
      { versionNo: 1, b: expect.any(String) as string },
      { versionNo: 2, b: body },
    ]);
    const change = (await changesOf(cardId)).at(-1);
    expect(change).toEqual({
      id: expect.any(String) as string,
      type: 'COMMENT_EDITED',
      actor: s.assignee.userId,
      commentId,
      commentVersionId: comment?.versions[1]?.id,
      base: before.card.version,
      result: before.card.version,
      window: 168 * 3600 + 60,
    });
    expect({ card: await cardRow(cardId), revision: await boardRevision(s.boardId) }).toEqual(
      before,
    );
    expect((await jobsOf(cardId)).at(-1)).toEqual({ payload: { changeId: change?.id, cardId } });
    expect(await receiptOf(request.operationId)).toEqual({
      actorUserId: s.assignee.userId,
      commandType: 'comment.edit',
      targetType: 'comment',
      targetId: commentId,
      cardId,
      status: 'APPLIED',
      outcomeCode: 'OK',
      resultRef: { commentId, versionNo: 2 },
    });
    // A third version from the second.
    expect(expectResult(await edit(s.assignee.token, commentId, editBody(2))).versionNo).toBe(3);
  });

  it('the author deletes: the marker set, one COMMENT_DELETED change, every version kept (AC-28)', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.owner, cardId);
    expectResult(await edit(s.owner.token, commentId, editBody(1)));
    const kept = (await commentRow(commentId))?.versions;
    const version = (await cardRow(cardId)).version;
    const request = deleteBody(2);
    expect(expectResult(await remove(s.owner.token, commentId, request))).toEqual({
      commentId,
      versionNo: 2,
    });
    expect(await commentRow(commentId)).toEqual({
      currentVersionNo: 2,
      deleted: true,
      versions: kept,
    });
    const change = (await changesOf(cardId)).at(-1);
    expect(change).toMatchObject({
      type: 'COMMENT_DELETED',
      actor: s.owner.userId,
      commentId,
      commentVersionId: null,
      base: version,
      result: version,
    });
    expect((await jobsOf(cardId)).at(-1)).toEqual({ payload: { changeId: change?.id, cardId } });
    expect(await receiptOf(request.operationId)).toMatchObject({
      commandType: 'comment.delete',
      targetType: 'comment',
      targetId: commentId,
      cardId,
      status: 'APPLIED',
    });
  });

  it('refuses an edit with the current text as COMMENT_UNCHANGED, stored, and changes nothing', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const body = text();
    const commentId = await commentOn(s.assignee, cardId, body);
    const before = await stateOf(s, cardId);
    const request = editBody(1, ` ${body} `);
    expectError(await edit(s.assignee.token, commentId, request), 'COMMENT_UNCHANGED', 409);
    expect(await receiptOf(request.operationId)).toMatchObject({
      status: 'REJECTED',
      outcomeCode: 'COMMENT_UNCHANGED',
      resultRef: null,
    });
    expect(await stateOf(s, cardId)).toEqual(before);
  });

  describe('the comment version check (System Design §4.8.2, D-22)', () => {
    it.each([
      ['an edit based on a version the comment never had', 'edit', 3],
      ['a delete based on a version the comment never had', 'delete', 5],
    ] as const)('%s answers STALE_REFRESH, stored, and changes nothing', async (_, kind, base) => {
      const s = await setup();
      const cardId = await newCard(s);
      const commentId = await commentOn(s.assignee, cardId);
      expectResult(await edit(s.assignee.token, commentId, editBody(1)));
      const before = await stateOf(s, cardId);
      const request = kind === 'edit' ? editBody(base) : deleteBody(base);
      const response =
        kind === 'edit'
          ? await edit(s.assignee.token, commentId, request)
          : await remove(s.assignee.token, commentId, request);
      expectError(response, 'STALE_REFRESH', 409);
      expect(await receiptOf(request.operationId)).toMatchObject({
        status: 'REJECTED',
        outcomeCode: 'STALE_REFRESH',
      });
      expect(await stateOf(s, cardId)).toEqual(before);
    });

    // System Design §4.8.2 step 4: a command based on an older version overlaps the edit that wrote
    // the newer one, which can still be disputed, so it is recorded and changes the comment not.
    it.each([
      ['an edit based on an older version', 'edit'],
      ['a delete based on an older version', 'delete'],
    ] as const)('%s is recorded against the edit that made it stale', async (_, kind) => {
      const s = await setup();
      const cardId = await newCard(s);
      const commentId = await commentOn(s.assignee, cardId);
      expectResult(await edit(s.assignee.token, commentId, editBody(1)));
      const before = await commentRow(commentId);
      const request = kind === 'edit' ? editBody(1) : deleteBody(1);
      const response =
        kind === 'edit'
          ? await edit(s.assignee.token, commentId, request)
          : await remove(s.assignee.token, commentId, request);
      const data = expectCommentRecorded(response);
      expect(data).toMatchObject({ commentId, versionNo: 2 });
      expect(await objectionOf(fixtureClient(), data.objectionId)).toMatchObject({
        kind: 'CONFLICT_PROPOSAL',
        targetType: 'COMMENT_EDITED',
        targetFinality: 'UNDER_CASE',
      });
      expect(await receiptOf(request.operationId)).toMatchObject({
        status: 'DISPUTE_RECORDED',
        outcomeCode: 'DISPUTE_RECORDED',
      });
      expect(await commentRow(commentId)).toEqual(before);
    });

    it('an edit or a delete of a deleted comment at its current version answers STALE_REFRESH', async () => {
      const s = await setup();
      const cardId = await newCard(s);
      const commentId = await commentOn(s.assignee, cardId);
      expectResult(await remove(s.assignee.token, commentId, deleteBody(1)));
      const before = await stateOf(s, cardId);
      const edited = editBody(1);
      expectError(await edit(s.assignee.token, commentId, edited), 'STALE_REFRESH', 409);
      const deleted = deleteBody(1);
      expectError(await remove(s.assignee.token, commentId, deleted), 'STALE_REFRESH', 409);
      for (const request of [edited, deleted]) {
        expect(await receiptOf(request.operationId)).toMatchObject({
          outcomeCode: 'STALE_REFRESH',
        });
      }
      expect(await stateOf(s, cardId)).toEqual(before);
    });

    it('classifies before the text: a stale edit with the current text is recorded, not COMMENT_UNCHANGED', async () => {
      const s = await setup();
      const cardId = await newCard(s);
      const commentId = await commentOn(s.assignee, cardId);
      const current = editBody(1);
      expectResult(await edit(s.assignee.token, commentId, current));
      const stale = editBody(1, current.body);
      expectCommentRecorded(await edit(s.assignee.token, commentId, stale));
      expect(await receiptOf(stale.operationId)).toMatchObject({
        outcomeCode: 'DISPUTE_RECORDED',
      });
    });

    it('checks the author before the version: another person editing a deleted comment gets 403', async () => {
      const s = await setup();
      const cardId = await newCard(s);
      const commentId = await commentOn(s.assignee, cardId);
      expectResult(await remove(s.assignee.token, commentId, deleteBody(1)));
      expectError(await edit(s.reviewer.token, commentId, editBody(9)), 'FORBIDDEN', 403);
    });

    // Two tabs of one author based on version 1: the second waits on the card row the first holds
    // FOR UPDATE, proven in pg_stat_activity, then reads the committed version 2 and is recorded as
    // an objection against the first edit (System Design §4.8.2 step 4).
    it('two edits from one version: the second waits for the first, then is recorded against it', async () => {
      const s = await setup();
      const cardId = await newCard(s);
      const commentId = await commentOn(s.assignee, cardId);
      const barrier = useBarrier();
      const held = barrier.checkpoint('first edit before COMMIT', 'beforeCommit', {
        label: 'comment.edit',
      });
      const firstBody = editBody(1);
      const secondBody = editBody(1);
      const first = edit(s.assignee.token, commentId, firstBody).then((response) => response);
      await held.reached;
      const second = edit(s.assignee.token, commentId, secondBody).then((response) => response);
      const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
      expect(wait.waitEventType).toBe('Lock');
      held.release();
      expect(expectResult(await first).versionNo).toBe(2);
      const data = expectCommentRecorded(await second);
      expect(await objectionOf(fixtureClient(), data.objectionId)).toMatchObject({
        kind: 'CONFLICT_PROPOSAL',
        targetType: 'COMMENT_EDITED',
      });
      expect(await receiptOf(secondBody.operationId)).toMatchObject({
        status: 'DISPUTE_RECORDED',
        outcomeCode: 'DISPUTE_RECORDED',
      });
      const comment = await commentRow(commentId);
      expect(comment?.versions.map((version) => version.versionNo)).toEqual([1, 2]);
      expect(comment?.versions[1]?.body).toBe(firstBody.body);
      expect((await changesOf(cardId)).filter((c) => c.type === 'COMMENT_EDITED')).toHaveLength(1);
    });
  });

  // System Design §4.8.1: the anchor is the last statement before COMMIT. PostgreSQL records, in
  // each row version, the transaction (xmin) and the statement (cmin) that wrote it.
  it.each(['edit', 'delete'] as const)(
    'a comment %s anchors its change in the last statement of the transaction',
    async (command) => {
      const s = await setup();
      const cardId = await newCard(s);
      const commentId = await commentOn(s.assignee, cardId);
      const request = command === 'edit' ? editBody(1) : deleteBody(1);
      const send = command === 'edit' ? edit : remove;
      expectResult(await send(s.assignee.token, commentId, request));
      const changeType = command === 'edit' ? 'COMMENT_EDITED' : 'COMMENT_DELETED';
      const rows = await testDb().prisma.$queryRaw<
        { name: string; tx: string; statement: number }[]
      >`
        SELECT 'change' AS name, xmin::text AS tx, cmin::text::int AS statement
          FROM card_changes WHERE comment_id = ${commentId}::uuid
        UNION ALL SELECT 'receipt', xmin::text, cmin::text::int
          FROM operation_receipts WHERE id = ${request.operationId}::uuid
        UNION ALL SELECT 'comment', xmin::text, cmin::text::int
          FROM comments WHERE id = ${commentId}::uuid
        UNION ALL SELECT 'version', xmin::text, cmin::text::int
          FROM comment_versions WHERE comment_id = ${commentId}::uuid AND version_no = 2
        UNION ALL SELECT 'job', j.xmin::text, j.cmin::text::int
          FROM jobs j JOIN card_changes ch ON ch.id::text = j.payload ->> 'changeId'
         WHERE ch.comment_id = ${commentId}::uuid AND ch.change_type = ${changeType}::card_change_type`;
      const expected = ['change', 'comment', 'job', 'receipt'];
      if (command === 'edit') expected.push('version');
      expect(rows.map((row) => row.name).sort()).toEqual(expected.sort());
      expect(new Set(rows.map((row) => row.tx)).size).toBe(1);
      const anchor = rows.find((row) => row.name === 'change')?.statement ?? -1;
      for (const row of rows.filter((other) => other.name !== 'change')) {
        expect({ name: row.name, before: row.statement < anchor }).toEqual({
          name: row.name,
          before: true,
        });
      }
    },
  );

  it('an owner may not edit or delete another author’s comment (AC-27), stored as FORBIDDEN', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    const before = await stateOf(s, cardId);
    const edited = editBody(1);
    expectError(await edit(s.owner.token, commentId, edited), 'FORBIDDEN', 403);
    const deleted = deleteBody(1);
    expectError(await remove(s.owner.token, commentId, deleted), 'FORBIDDEN', 403);
    for (const request of [edited, deleted]) {
      expect(await receiptOf(request.operationId)).toMatchObject({
        status: 'REJECTED',
        outcomeCode: 'FORBIDDEN',
      });
    }
    expect(await stateOf(s, cardId)).toEqual(before);
  });

  // FR-21: replaced while deactivated, then active again as an unassigned member.
  it('a replaced author can no longer comment, edit or delete, and it is stored as FORBIDDEN', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    const next = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
    await setEpisode(s.assignee, 'DEACTIVATED');
    const replaced = await as(s.owner.token)
      .post(`/cards/${cardId}/replace-assignment`)
      .send({
        operationId: uuidv7(),
        expectedVersion: 0,
        contextRef: await cardRef(s.owner.token, cardId, 0),
        role: 'ASSIGNEE',
        newUserId: next.userId,
      });
    expect(replaced.status).toBe(200);
    await setEpisode(s.assignee, 'ACTIVE');
    const before = await stateOf(s, cardId);
    for (const [response, request] of [
      [edit, editBody(1)],
      [remove, deleteBody(1)],
      [(token: string, _: string, body: object) => create(token, cardId, body), createBody()],
    ] as const) {
      expectError(await response(s.assignee.token, commentId, request), 'FORBIDDEN', 403);
      expect(await receiptOf(request.operationId)).toMatchObject({ outcomeCode: 'FORBIDDEN' });
    }
    expect(await stateOf(s, cardId)).toEqual(before);
    // The new assignee may comment.
    await commentOn(next, cardId);
  });

  // System Design §4.8.3: the card's assignments are read under the comment's card lock, so a
  // replacement that commits first wins. The comment command of the replaced reviewer waits on the
  // board row the replacement holds FOR UPDATE, proven in pg_stat_activity, then reads the new
  // reviewer and is refused, stored (FR-21).
  it.each(['create', 'edit', 'delete'] as const)(
    'a comment %s waiting behind the replacement of its reviewer answers FORBIDDEN, stored',
    async (command) => {
      const s = await setup();
      const cardId = await newCard(s);
      const commentId = await commentOn(s.reviewer, cardId);
      const before = await commentRow(commentId);
      const next = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
      await makeEligible(next);
      await makeEligible(s.reviewer, false);
      const barrier = useBarrier();
      const held = barrier.checkpoint('replacement before COMMIT', 'beforeCommit', {
        label: 'card.replace-assignment',
      });
      const replacement = as(s.owner.token)
        .post(`/cards/${cardId}/replace-assignment`)
        .send({
          operationId: uuidv7(),
          expectedVersion: 0,
          contextRef: await cardRef(s.owner.token, cardId, 0),
          role: 'REVIEWER',
          newUserId: next.userId,
        })
        .then((response) => response);
      await held.reached;
      const request =
        command === 'create' ? createBody() : command === 'edit' ? editBody(1) : deleteBody(1);
      const pending = (
        command === 'create'
          ? create(s.reviewer.token, cardId, request)
          : command === 'edit'
            ? edit(s.reviewer.token, commentId, request)
            : remove(s.reviewer.token, commentId, request)
      ).then((response) => response);
      const pid = await lockWaiterPid();
      await waitUntilBlocked(testDb().prisma, pid);
      const [waiting] = await testDb().prisma.$queryRaw<{ query: string }[]>`
        SELECT query FROM pg_stat_activity WHERE pid = ${pid}`;
      expect(waiting?.query).toMatch(/FROM "boards"[\s\S]*FOR SHARE/);
      held.release();
      expect((await replacement).status).toBe(200);
      expectError(await pending, 'FORBIDDEN', 403);
      expect(await receiptOf(request.operationId)).toMatchObject({
        status: 'REJECTED',
        outcomeCode: 'FORBIDDEN',
      });
      expect(await commentCount(cardId)).toBe(1);
      expect(await commentRow(commentId)).toEqual(before);
    },
  );

  // System Design §4.8.3: the workspace membership is read under the organization lock, so a
  // removal that commits first wins. The comment command waits on the organization row the removal
  // holds FOR UPDATE, proven in pg_stat_activity, then finds no membership and stores nothing.
  it.each(['create', 'edit', 'delete'] as const)(
    'a comment %s waiting behind the author’s removal answers 404 and stores no receipt',
    async (command) => {
      const s = await setup();
      const cardId = await newCard(s);
      const commentId = await commentOn(s.assignee, cardId);
      const before = await commentRow(commentId);
      const barrier = useBarrier();
      const held = barrier.checkpoint('removal before COMMIT', 'beforeCommit', {
        label: 'membership.remove',
      });
      const removal = as(s.owner.token)
        .post(`/workspaces/${s.workspaceId}/members/${s.assignee.workspaceEpisodeId ?? ''}/remove`)
        .then((response) => response);
      await held.reached;
      const request =
        command === 'create' ? createBody() : command === 'edit' ? editBody(1) : deleteBody(1);
      const pending = (
        command === 'create'
          ? create(s.assignee.token, cardId, request)
          : command === 'edit'
            ? edit(s.assignee.token, commentId, request)
            : remove(s.assignee.token, commentId, request)
      ).then((response) => response);
      const pid = await lockWaiterPid();
      await waitUntilBlocked(testDb().prisma, pid);
      const [waiting] = await testDb().prisma.$queryRaw<{ query: string }[]>`
        SELECT query FROM pg_stat_activity WHERE pid = ${pid}`;
      expect(waiting?.query).toMatch(/FROM "organizations"[\s\S]*FOR SHARE/);
      held.release();
      expect((await removal).status).toBe(200);
      expectError(await pending, 'NOT_FOUND', 404);
      expect(await receiptOf(request.operationId)).toBeUndefined();
      expect(await commentCount(cardId)).toBe(1);
      expect(await commentRow(commentId)).toEqual(before);
    },
  );

  it('refuses a malformed edit or delete with 400 on its field, storing nothing', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    for (const [send, request, fields] of [
      [edit, editBody(1, '  '), ['body.body']],
      [edit, editBody(0), ['body.expectedVersionNo']],
      [edit, { operationId: uuidv7(), body: text() }, ['body.expectedVersionNo']],
      [remove, deleteBody(0), ['body.expectedVersionNo']],
      [remove, { ...deleteBody(1), body: text() }, ['body.body']],
    ] as const) {
      expectFields(await send(s.assignee.token, commentId, request), [...fields]);
      expect(await receiptOf(request.operationId)).toBeUndefined();
    }
  });
});

describe('every caller of the authorization matrix (FR-10, FR-23)', () => {
  const ADD: Record<WorkspaceActorState, [number, ErrorCode | 'OK', boolean]> = {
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

  it.each(WORKSPACE_ACTOR_STATES)('adding: a caller who is %s gets the cell', async (state) => {
    const s = await setup();
    const caller = await workspaceActorIn(s.workspaceId, s.organizationId, state);
    const [status, code, stored] = ADD[state];
    const cardId = await newCard(s);
    const before = await stateOf(s, cardId);
    const request = createBody();
    const response = await create(caller.token, cardId, request);
    if (code === 'OK') {
      expectResult(response);
      return;
    }
    expectError(response, code, status);
    expect(await stateOf(s, cardId)).toEqual(before);
    const receipt = await receiptOf(request.operationId);
    if (stored) expect(receipt).toMatchObject({ status: 'REJECTED', outcomeCode: code });
    else expect(receipt).toBeUndefined();
  });

  // The comment is the assignee's, so every caller below is not its author: the Workspace Owner
  // gets 403 as well (AC-27).
  const CHANGE: Record<WorkspaceActorState, [number, ErrorCode, boolean]> = {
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

  it.each(
    WORKSPACE_ACTOR_STATES.flatMap((state) => [
      ['editing', state],
      ['deleting', state],
    ]) as ['editing' | 'deleting', WorkspaceActorState][],
  )('%s another author’s comment: a caller who is %s gets the cell', async (kind, state) => {
    const s = await setup();
    const caller = await workspaceActorIn(s.workspaceId, s.organizationId, state);
    const [status, code, stored] = CHANGE[state];
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    const before = await stateOf(s, cardId);
    const request = kind === 'editing' ? editBody(1) : deleteBody(1);
    const response =
      kind === 'editing'
        ? await edit(caller.token, commentId, request)
        : await remove(caller.token, commentId, request);
    expectError(response, code, status);
    expect(await stateOf(s, cardId)).toEqual(before);
    const receipt = await receiptOf(request.operationId);
    if (stored) expect(receipt).toMatchObject({ status: 'REJECTED', outcomeCode: code });
    else expect(receipt).toBeUndefined();
  });

  it('an author deactivated in the workspace gets 403, not stored (the read check first)', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    await setEpisode(s.assignee, 'DEACTIVATED');
    const request = editBody(1);
    expectError(await edit(s.assignee.token, commentId, request), 'FORBIDDEN', 403);
    expect(await receiptOf(request.operationId)).toBeUndefined();
  });

  const READ: Record<WorkspaceActorState, [number, ErrorCode | 'OK']> = {
    none: [404, 'NOT_FOUND'],
    'organization member': [404, 'NOT_FOUND'],
    'deactivated organization member': [404, 'NOT_FOUND'],
    'ended in workspace': [404, 'NOT_FOUND'],
    'deactivated in workspace': [403, 'FORBIDDEN'],
    'deactivated in organization': [403, 'FORBIDDEN'],
    'workspace member': [200, 'OK'],
    'workspace owner': [200, 'OK'],
    'organization owner': [200, 'OK'],
    'other workspace owner': [404, 'NOT_FOUND'],
  };

  it.each(WORKSPACE_ACTOR_STATES)(
    'reading the comment and version pages: a caller who is %s gets the cell (FR-10)',
    async (state) => {
      const s = await setup();
      const caller = await workspaceActorIn(s.workspaceId, s.organizationId, state);
      const [status, code] = READ[state];
      const cardId = await newCard(s);
      const commentId = await commentOn(s.assignee, cardId);
      const pages = [
        await as(caller.token).get(`/cards/${cardId}/comments`),
        await as(caller.token).get(`/comments/${commentId}/versions`),
      ];
      for (const response of pages) {
        if (code === 'OK') expect(response.status).toBe(200);
        else expectError(response, code, status);
      }
    },
  );
});

describe('the board and the workspace', () => {
  const archive = (s: Setup) =>
    fixtureClient().query(
      `UPDATE boards SET status = 'ARCHIVED', archived_at = now(), archived_by_user_id = $2
        WHERE id = $1`,
      [s.boardId, s.owner.userId],
    );

  it('an archived board refuses every comment command with BOARD_ARCHIVED, stored; reads stay', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    await archive(s);
    const before = await stateOf(s, cardId);
    const created = createBody();
    const edited = editBody(1);
    const deleted = deleteBody(1);
    expectError(await create(s.owner.token, cardId, created), 'BOARD_ARCHIVED', 409);
    expectError(await edit(s.assignee.token, commentId, edited), 'BOARD_ARCHIVED', 409);
    expectError(await remove(s.assignee.token, commentId, deleted), 'BOARD_ARCHIVED', 409);
    for (const request of [created, edited, deleted]) {
      expect(await receiptOf(request.operationId)).toMatchObject({ outcomeCode: 'BOARD_ARCHIVED' });
    }
    expect(await stateOf(s, cardId)).toEqual(before);
    // The authority before the board, the board before the version.
    const member = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
    expectError(await create(member.token, cardId, createBody()), 'FORBIDDEN', 403);
    expectError(await edit(s.owner.token, commentId, editBody(1)), 'FORBIDDEN', 403);
    expectError(await remove(s.owner.token, commentId, deleteBody(1)), 'FORBIDDEN', 403);
    expectError(await edit(s.assignee.token, commentId, editBody(7)), 'BOARD_ARCHIVED', 409);
    expect((await as(s.owner.token).get(`/cards/${cardId}/comments`)).status).toBe(200);
  });

  it('a pending workspace refuses with WORKSPACE_NOT_ACTIVE, before the board', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    await archive(s);
    await fixtureClient().query(
      `UPDATE workspaces SET status = 'PENDING_ACTIVATION', activated_at = NULL WHERE id = $1`,
      [s.workspaceId],
    );
    const created = createBody();
    expectError(await create(s.owner.token, cardId, created), 'WORKSPACE_NOT_ACTIVE', 409);
    const edited = editBody(1);
    expectError(await edit(s.assignee.token, commentId, edited), 'WORKSPACE_NOT_ACTIVE', 409);
    for (const request of [created, edited]) {
      expect(await receiptOf(request.operationId)).toMatchObject({
        outcomeCode: 'WORKSPACE_NOT_ACTIVE',
      });
    }
    // The author rule before the workspace: the owner is not the author.
    expectError(await edit(s.owner.token, commentId, editBody(1)), 'FORBIDDEN', 403);
    expectError(await remove(s.owner.token, commentId, deleteBody(1)), 'FORBIDDEN', 403);
  });
});

describe('the comment page and the version page (ERD Q-08, FR-23)', () => {
  const page = (token: string, cardId: string, query: Record<string, string> = {}) =>
    as(token).get(`/cards/${cardId}/comments`).query(query);

  it('lists comments in creation order with their current text, edited and deleted state', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const bodies = [text(), text(), text()] as const;
    const ids = [
      await commentOn(s.assignee, cardId, bodies[0]),
      await commentOn(s.reviewer, cardId, bodies[1]),
      await commentOn(s.owner, cardId, bodies[2]),
    ] as const;
    const editedBody = text();
    expectResult(await edit(s.reviewer.token, ids[1], editBody(1, editedBody)));
    expectResult(await remove(s.owner.token, ids[2], deleteBody(1)));
    const [times] = await testDb().prisma.$queryRaw<{ edited: Date; deleted: Date }[]>`
      SELECT (SELECT created_at FROM comment_versions WHERE comment_id = ${ids[1]}::uuid
               AND version_no = 2) AS edited,
             (SELECT deleted_at FROM comments WHERE id = ${ids[2]}::uuid) AS deleted`;

    const first = commentPage.parse((await page(s.owner.token, cardId, { limit: '2' })).body);
    expect(first.meta).toEqual({ nextCursor: ids[1], hasMore: true, limit: 2 });
    const second = commentPage.parse(
      (await page(s.owner.token, cardId, { limit: '2', cursor: ids[1] })).body,
    );
    expect(second.meta).toEqual({ nextCursor: null, hasMore: false, limit: 2 });
    const items = [...first.data, ...second.data];
    const name = async (userId: string) => {
      const [row] = await testDb().prisma.$queryRaw<{ name: string }[]>`
        SELECT name FROM users WHERE id = ${userId}::uuid`;
      return row?.name;
    };
    // toEqual ignores a key set to undefined: the creation times are checked below.
    expect(items.map((item) => ({ ...item, createdAt: undefined }))).toEqual([
      {
        id: ids[0],
        author: { id: s.assignee.userId, name: await name(s.assignee.userId) },
        versionNo: 1,
        edited: false,
        editedAt: null,
        deletedAt: null,
        body: bodies[0],
        contextRef: expect.any(String) as unknown,
      },
      {
        id: ids[1],
        author: { id: s.reviewer.userId, name: await name(s.reviewer.userId) },
        versionNo: 2,
        edited: true,
        editedAt: times?.edited.toISOString(),
        deletedAt: null,
        body: editedBody,
        contextRef: expect.any(String) as unknown,
      },
      {
        id: ids[2],
        author: { id: s.owner.userId, name: await name(s.owner.userId) },
        versionNo: 1,
        edited: false,
        editedAt: null,
        deletedAt: times?.deleted.toISOString(),
        body: null,
        contextRef: expect.any(String) as unknown,
      },
    ]);
    // An edit keeps the creation order.
    expect(items.map((item) => item.createdAt)).toEqual(
      [...items.map((item) => item.createdAt)].sort(),
    );
  });

  it('the version page returns every version of a deleted comment, in version order (FR-23)', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const bodies = [text(), text(), text()] as const;
    const commentId = await commentOn(s.assignee, cardId, bodies[0]);
    expectResult(await edit(s.assignee.token, commentId, editBody(1, bodies[1])));
    expectResult(await edit(s.assignee.token, commentId, editBody(2, bodies[2])));
    expectResult(await remove(s.assignee.token, commentId, deleteBody(3)));
    const versions = (await commentRow(commentId))?.versions ?? [];
    const cursor = versions[1]?.id ?? '';
    const first = versionPage.parse(
      (await as(s.reviewer.token).get(`/comments/${commentId}/versions`).query({ limit: '2' }))
        .body,
    );
    expect(first.meta).toEqual({ nextCursor: versions[1]?.id, hasMore: true, limit: 2 });
    const rest = versionPage.parse(
      (await as(s.reviewer.token).get(`/comments/${commentId}/versions`).query({ cursor })).body,
    );
    expect(
      [...first.data, ...rest.data].map(({ versionNo, body }) => ({ versionNo, body })),
    ).toEqual([
      { versionNo: 1, body: bodies[0] },
      { versionNo: 2, body: bodies[1] },
      { versionNo: 3, body: bodies[2] },
    ]);
    expect(rest.meta.hasMore).toBe(false);
  });

  it('answers an unknown card or comment with 404 and a foreign or malformed cursor with 400', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const other = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    const foreign = await commentOn(s.assignee, other);
    expectError(await page(s.owner.token, uuidv7()), 'NOT_FOUND', 404);
    expectError(await as(s.owner.token).get(`/comments/${uuidv7()}/versions`), 'NOT_FOUND', 404);
    expectFields(await page(s.owner.token, cardId, { cursor: foreign }), ['query.cursor']);
    expectFields(await page(s.owner.token, cardId, { cursor: 'x' }), ['query.cursor']);
    expectFields(await page(s.owner.token, cardId, { order: 'desc' }), ['query.order']);
    const otherVersion = (await commentRow(foreign))?.versions[0]?.id ?? '';
    expectFields(
      await as(s.owner.token)
        .get(`/comments/${commentId}/versions`)
        .query({ cursor: otherVersion }),
      ['query.cursor'],
    );
  });

  it('the history names the comment of each comment change and nothing elsewhere (FR-24)', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    expectResult(await edit(s.assignee.token, commentId, editBody(1)));
    expectResult(await remove(s.assignee.token, commentId, deleteBody(2)));
    const history = historyPage.parse(
      (await as(s.reviewer.token).get(`/cards/${cardId}/changes`)).body,
    );
    expect(history.data.map(({ changeType, comment }) => ({ changeType, comment }))).toEqual([
      { changeType: 'CREATED', comment: null },
      { changeType: 'COMMENT_EDITED', comment: { id: commentId, versionNo: 2 } },
      { changeType: 'COMMENT_DELETED', comment: { id: commentId, versionNo: null } },
    ]);
  });
});

describe('a card command behind a comment change (System Design §4.8.2 step 3)', () => {
  // The description edit moves the card to version 1; the comment changes are recorded at
  // resulting version 1 too, so a start based on version 0 reads all of them as later changes.
  it.each(['edit', 'delete'] as const)(
    'a start based before a comment %s applies: comment changes write no card element',
    async (kind) => {
      const s = await setup();
      const cardId = await newCard(s);
      const described = await as(s.owner.token)
        .patch(`/cards/${cardId}`)
        .send({
          operationId: uuidv7(),
          expectedVersion: 0,
          contextRef: await cardRef(s.owner.token, cardId, 0),
          description: recordSecret(`D ${uuidv7()}`),
        });
      expect(described.status).toBe(200);
      const commentId = await commentOn(s.reviewer, cardId);
      expectResult(
        kind === 'edit'
          ? await edit(s.reviewer.token, commentId, editBody(1))
          : await remove(s.reviewer.token, commentId, deleteBody(1)),
      );
      expect((await changesOf(cardId)).at(-1)).toMatchObject({ base: 1, result: 1 });
      const started = await as(s.assignee.token)
        .post(`/cards/${cardId}/start`)
        .send({
          operationId: uuidv7(),
          expectedVersion: 0,
          contextRef: await cardRef(s.assignee.token, cardId, 0),
        });
      expect(started.status).toBe(200);
      expect(await cardRow(cardId)).toEqual({ version: 2, status: 'IN_PROGRESS' });
    },
  );
});

describe('the operation ID, the session and the limit', () => {
  it('answers a duplicate with the stored outcome and refuses a reused ID with other content', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const request = createBody();
    const first = expectResult(await create(s.assignee.token, cardId, request));
    const after = await stateOf(s, cardId);
    expect(expectResult(await create(s.assignee.token, cardId, request))).toEqual(first);
    expect(await stateOf(s, cardId)).toEqual(after);
    expectError(
      await create(s.assignee.token, cardId, { ...request, body: text() }),
      'OPERATION_ID_REUSED',
      409,
    );
    const edited = editBody(1);
    const answer = expectResult(await edit(s.assignee.token, first.commentId, edited));
    expect(expectResult(await edit(s.assignee.token, first.commentId, edited))).toEqual(answer);
    expect((await commentRow(first.commentId))?.currentVersionNo).toBe(2);
  });

  it('a duplicate from an author who lost access meets the read rule, not the stored outcome', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const request = createBody();
    expectResult(await create(s.assignee.token, cardId, request));
    const receipt = await receiptOf(request.operationId);
    await setEpisode(s.assignee, 'DEACTIVATED');
    expectError(await create(s.assignee.token, cardId, request), 'FORBIDDEN', 403);
    expect(await receiptOf(request.operationId)).toEqual(receipt);
  });

  it('answers no session with 401 and an unverified account with 403 on every route, storing nothing', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    const unverified = await account();
    type Agent = Pick<ReturnType<typeof as>, 'get' | 'post' | 'patch'>;
    const sends = [
      (agent: Agent) => agent.post(`/cards/${cardId}/comments`).send(createBody()),
      (agent: Agent) => agent.patch(`/comments/${commentId}`).send(editBody(1)),
      (agent: Agent) => agent.post(`/comments/${commentId}/delete`).send(deleteBody(1)),
      (agent: Agent) => agent.get(`/cards/${cardId}/comments`),
      (agent: Agent) => agent.get(`/comments/${commentId}/versions`),
    ];
    for (const send of sends) {
      expectError(await send(api()), 'UNAUTHENTICATED', 401);
      expectError(await send(as(unverified.token)), 'EMAIL_NOT_VERIFIED', 403);
    }
    expect((await commentRow(commentId))?.currentVersionNo).toBe(1);
  });

  it('the three commands count against card.write: a full limiter answers 429 and stores nothing', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    // The assignee spent one request on the comment.
    for (let count = 0; count < 599; count += 1) {
      rateLimiter().consume('card.write', s.assignee.userId, 600, 3600);
    }
    for (const [send, request] of [
      [(token: string, _: string, body: object) => create(token, cardId, body), createBody()],
      [edit, editBody(1)],
      [remove, deleteBody(1)],
    ] as const) {
      expectLimited(await send(s.assignee.token, commentId, request), 3600);
      expect(await receiptOf(request.operationId)).toBeUndefined();
    }
    // The pages have no limit, as every read.
    expect((await as(s.assignee.token).get(`/cards/${cardId}/comments`)).status).toBe(200);
    expect((await as(s.assignee.token).get(`/comments/${commentId}/versions`)).status).toBe(200);
  });

  it('the path table rows: no board revision, the card in shared mode only for a creation', () => {
    expect(CARD_PATHS['comment.create'].advancesBoardRevision).toBe(false);
    expect(CARD_PATHS['comment.create'].locks.at(-1)).toEqual({
      level: 'card',
      table: 'cards',
      mode: 'SHARE',
    });
    expect(CARD_PATHS['comment.edit'].locks.at(-2)).toMatchObject({
      level: 'card',
      mode: 'UPDATE',
    });
  });
});

it('logs IDs and codes only, and stores no comment text in a receipt or a job', async () => {
  const s = await setup();
  const cardId = await newCard(s);
  const body = text();
  const edited = text();
  const mark = logMark();
  const created = createBody(body);
  const { commentId } = expectResult(await create(s.assignee.token, cardId, created));
  const editRequest = editBody(1, edited);
  expectResult(await edit(s.assignee.token, commentId, editRequest));
  expectError(
    await edit(s.assignee.token, commentId, editBody(2, edited)),
    'COMMENT_UNCHANGED',
    409,
  );
  expect(logged('card.command', mark)).toMatchObject([
    {
      level: INFO,
      command: 'comment.create',
      status: 'APPLIED',
      code: 'OK',
      cardId,
      commentId,
      operationId: created.operationId,
      userId: s.assignee.userId,
    },
    { level: INFO, command: 'comment.edit', status: 'APPLIED', commentId },
    { level: WARN, command: 'comment.edit', status: 'REJECTED', code: 'COMMENT_UNCHANGED' },
  ]);
  const [texts] = await testDb().prisma.$queryRaw<{ found: number }[]>`
    SELECT count(*)::integer AS found FROM jobs j, operation_receipts r
     WHERE j.payload::text LIKE ${`%${body}%`} OR r.result_ref::text LIKE ${`%${body}%`}
        OR j.payload::text LIKE ${`%${edited}%`} OR r.result_ref::text LIKE ${`%${edited}%`}`;
  expect(texts?.found).toBe(0);
  expectNoSecretLogged();
});

it('logs the card of an edit and a delete, and names no comment that was never created', async () => {
  const s = await setup();
  const cardId = await newCard(s);
  const mark = logMark();
  const created = createBody();
  const { commentId } = expectResult(await create(s.assignee.token, cardId, created));
  expectResult(await create(s.assignee.token, cardId, created));
  const member = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
  expectError(await create(member.token, cardId, createBody()), 'FORBIDDEN', 403);
  expectResult(await edit(s.assignee.token, commentId, editBody(1)));
  expectResult(await remove(s.assignee.token, commentId, deleteBody(2)));
  expectError(await edit(s.owner.token, commentId, editBody(2)), 'FORBIDDEN', 403);
  expectError(await remove(s.owner.token, commentId, deleteBody(2)), 'FORBIDDEN', 403);
  const unknownCard = uuidv7();
  expectError(await create(s.assignee.token, unknownCard, createBody()), 'NOT_FOUND', 404);
  // Refused after the card is found, before the receipt: the line still names the card.
  const outsider = await workspaceActorIn(s.workspaceId, s.organizationId, 'organization member');
  expectError(await create(outsider.token, cardId, createBody()), 'NOT_FOUND', 404);
  expectError(await edit(outsider.token, commentId, editBody(2)), 'NOT_FOUND', 404);
  const lines = logged('card.command', mark);
  expect(lines).toMatchObject([
    { command: 'comment.create', status: 'APPLIED', cardId, commentId },
    { command: 'comment.create', status: 'APPLIED', cardId, commentId },
    { command: 'comment.create', status: 'REJECTED', code: 'FORBIDDEN', cardId },
    { command: 'comment.edit', status: 'APPLIED', cardId, commentId },
    { command: 'comment.delete', status: 'APPLIED', cardId, commentId },
    { command: 'comment.edit', status: 'REJECTED', code: 'FORBIDDEN', cardId, commentId },
    { command: 'comment.delete', status: 'REJECTED', code: 'FORBIDDEN', cardId, commentId },
    { command: 'comment.create', status: null, code: 'NOT_FOUND', cardId: unknownCard },
    { command: 'comment.create', status: null, code: 'NOT_FOUND', cardId },
    { command: 'comment.edit', status: null, code: 'NOT_FOUND', cardId, commentId },
  ]);
  expect(lines[2]).not.toHaveProperty('commentId');
  expect(lines[7]).not.toHaveProperty('commentId');
  expect(lines[8]).not.toHaveProperty('commentId');
  expect(new Set(lines.map((line) => line.commentId).filter(Boolean))).toEqual(
    new Set([commentId]),
  );
});

describe('a duplicate command from an author who lost read access (System Design §4.3, D-13)', () => {
  it('an edit meets the read rule, not the stored outcome', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    const request = editBody(1);
    expectResult(await edit(s.assignee.token, commentId, request));
    const receipt = await receiptOf(request.operationId);
    await setEpisode(s.assignee, 'DEACTIVATED');
    expectError(await edit(s.assignee.token, commentId, request), 'FORBIDDEN', 403);
    expect(await receiptOf(request.operationId)).toEqual(receipt);
  });

  it('a delete meets the read rule, not the stored outcome', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await commentOn(s.assignee, cardId);
    const request = deleteBody(1);
    expectResult(await remove(s.assignee.token, commentId, request));
    const receipt = await receiptOf(request.operationId);
    await setEpisode(s.assignee, 'DEACTIVATED');
    expectError(await remove(s.assignee.token, commentId, request), 'FORBIDDEN', 403);
    expect(await receiptOf(request.operationId)).toEqual(receipt);
  });
});
