// Attachment removal through HTTP on real PostgreSQL and the Compose MinIO (FR-22, System Design
// §5.4.3, §4.8.2, §4.8.3): an effective Workspace Owner removes any active file, the assignee or
// reviewer only a file they uploaded while they still hold that assignment. A removal marks the
// file REMOVED and names its change, records one ATTACHMENT_REMOVED change, advances the card
// version and keeps the board revision; the object is never deleted (retention). Files are made
// through the upload and finalization routes, so the uploader is the one the change records.
// Filenames and file contents are recorded secrets: none may reach a log line or a receipt.
import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import {
  cardCommandResultSchema,
  cardDetailSchema,
  type ErrorCode,
  successEnvelopeSchema,
  uploadAttemptResultSchema,
} from '@workaholyx/contracts';
import type { Response } from 'supertest';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { CARD_PATHS } from '../support/card-paths';
import {
  cardContextRef,
  insertAttachment,
  insertBoard,
  insertCardChange,
  objectionOf,
} from '../support/fixtures';
import {
  api,
  appGet,
  as,
  cookie,
  account,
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
const uploadEnvelope = successEnvelopeSchema(uploadAttemptResultSchema);
const detailEnvelope = successEnvelopeSchema(cardDetailSchema);
const BUCKET = process.env.S3_BUCKET_ATTACHMENTS ?? '';

interface Setup {
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly boardId: string;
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

/** A card of the owner, assigned to the assignee and reviewed by the reviewer, at version 0. */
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

interface CardState {
  readonly version: number;
  readonly boardRevision: number;
  readonly active: number;
  readonly removed: number;
  readonly removalChanges: number;
}

async function cardState(cardId: string): Promise<CardState> {
  const [row] = await testDb().prisma.$queryRaw<CardState[]>`
    SELECT c.version::integer AS version, b.board_revision::integer AS "boardRevision",
           (SELECT count(*)::integer FROM attachments a
             WHERE a.card_id = c.id AND a.state = 'ACTIVE') AS active,
           (SELECT count(*)::integer FROM attachments a
             WHERE a.card_id = c.id AND a.state = 'REMOVED') AS removed,
           (SELECT count(*)::integer FROM card_changes ch
             WHERE ch.card_id = c.id AND ch.change_type = 'ATTACHMENT_REMOVED')
             AS "removalChanges"
      FROM cards c JOIN boards b ON b.id = c.board_id WHERE c.id = ${cardId}::uuid`;
  if (row === undefined) throw new Error('No such card.');
  return row;
}

interface File {
  readonly attachmentId: string;
  readonly bytes: Buffer;
  readonly name: string;
}

/** A stored upload attempt of `actor`, as the upload route leaves it. */
async function storedFile(actor: WorkspaceActor, cardId: string): Promise<File> {
  const bytes = Buffer.from(`${recordSecret(`Notes ${uuidv7()}`)}\nline two\n`, 'utf8');
  const name = recordSecret(`file-${uuidv7()}.txt`);
  const uploaded = await as(actor.token)
    .post(`/cards/${cardId}/upload-attempts`)
    .query({ filename: name })
    .set('Content-Type', 'application/octet-stream')
    .send(bytes);
  expect(uploaded.status).toBe(200);
  return { attachmentId: uploadEnvelope.parse(uploaded.body).data.uploadAttemptId, bytes, name };
}

/**
 * A card token for the user behind the session `token`, based on `version` (default the current
 * one): the server refuses a token issued to another user or for another version than the body's.
 */
async function refFor(token: string, cardId: string, version?: number): Promise<string> {
  const { rows } = await fixtureClient().query<{ userId: string }>(
    'SELECT user_id AS "userId" FROM sessions WHERE token_verifier = $1',
    [verifierOf(token)],
  );
  return cardContextRef(
    fixtureClient(),
    rows[0]?.userId ?? '',
    cardId,
    version === undefined || version < 0 ? {} : { version },
  );
}

const finalizeAt = async (
  actor: WorkspaceActor,
  cardId: string,
  file: File,
  expectedVersion: number,
) =>
  as(actor.token)
    .post(`/cards/${cardId}/attachments`)
    .send({
      operationId: uuidv7(),
      expectedVersion,
      contextRef: await refFor(actor.token, cardId, expectedVersion),
      uploadAttemptId: file.attachmentId,
    });

/** Uploads and finalizes a file as `actor` at the card's current version. */
async function addFile(actor: WorkspaceActor, cardId: string): Promise<File> {
  const file = await storedFile(actor, cardId);
  const finalized = await finalizeAt(actor, cardId, file, (await cardState(cardId)).version);
  expect(finalized.status).toBe(200);
  return file;
}

const removeBody = (expectedVersion: number) => ({ operationId: uuidv7(), expectedVersion });

// A retry of a command must carry the token of its first send, as a client resending the same
// request does: a fresh token is a different request body, which the receipt refuses.
const sentRefs = new Map<string, string>();

/** The file's card; an unknown or malformed file ID has none, and its token names no card. */
async function cardOfFile(attachmentId: string): Promise<string> {
  const { rows } = await fixtureClient().query<{ cardId: string }>(
    'SELECT card_id AS "cardId" FROM attachments WHERE id::text = $1',
    [attachmentId],
  );
  return rows[0]?.cardId ?? uuidv7();
}

const remove = async (
  token: string,
  attachmentId: string,
  body: { operationId?: string; expectedVersion?: number; [field: string]: unknown },
) => {
  const key = `${token}:${body.operationId ?? ''}`;
  const contextRef =
    sentRefs.get(key) ??
    (await refFor(token, await cardOfFile(attachmentId), body.expectedVersion));
  sentRefs.set(key, contextRef);
  return as(token)
    .post(`/attachments/${attachmentId}/remove`)
    .send({ ...body, contextRef });
};

function expectApplied(response: Response): { cardId: string; version: number } {
  // The body of a refusal is part of the failure message.
  const refusal: unknown = response.status === 200 ? null : response.body;
  expect({ status: response.status, refusal }).toEqual({ status: 200, refusal: null });
  const parsed = resultEnvelope.parse(response.body);
  expect(parsed).toMatchObject({ errors: null, code: 'OK', status: 200 });
  return parsed.data;
}

const s3 = (): S3Client => appGet(S3Client);

async function keysUnder(prefix: string): Promise<string[]> {
  const listed = await s3().send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix }));
  return (listed.Contents ?? []).map((item) => item.Key ?? '').sort();
}

async function bytesAt(key: string): Promise<Buffer> {
  const output = await s3().send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
  return Buffer.from((await output.Body?.transformToByteArray()) ?? []);
}

const finalKey = (cardId: string, attachmentId: string) =>
  `attachments/cards/${cardId}/${attachmentId}`;

async function receiptOf(
  operationId: string,
): Promise<{ status: string; code: string | null } | undefined> {
  const [row] = await testDb().prisma.$queryRaw<{ status: string; code: string | null }[]>`
    SELECT status::text AS status, outcome_code AS code
      FROM operation_receipts WHERE id = ${operationId}::uuid`;
  return row;
}

async function stateOf(
  attachmentId: string,
): Promise<{ state: string; removedChangeId: string | null }> {
  const [row] = await testDb().prisma.$queryRaw<
    { state: string; removedChangeId: string | null }[]
  >`SELECT state::text AS state, removed_change_id AS "removedChangeId"
      FROM attachments WHERE id = ${attachmentId}::uuid`;
  if (row === undefined) throw new Error('No such file.');
  return row;
}

/** Refused and stored: the receipt holds the code, and the card and its files are as before. */
async function expectStoredRefusal(
  response: Response,
  body: { operationId: string },
  code: ErrorCode,
  status: number,
  cardId: string,
  before: CardState,
): Promise<void> {
  expectError(response, code, status);
  expect(await receiptOf(body.operationId)).toEqual({ status: 'REJECTED', code });
  expect(await cardState(cardId)).toEqual(before);
}

type Step = 'start' | 'submit' | 'begin-review' | 'approve' | 'request-revision';

async function walk(s: Setup, cardId: string, steps: readonly Step[]): Promise<void> {
  for (const step of steps) {
    const { version } = await cardState(cardId);
    const reviewing = step === 'begin-review' || step === 'approve' || step === 'request-revision';
    const extra =
      step === 'submit'
        ? { workSummary: recordSecret(`Summary ${uuidv7()}`) }
        : step === 'request-revision'
          ? { reason: recordSecret(`Reason ${uuidv7()}`) }
          : {};
    const response = await as((reviewing ? s.reviewer : s.assignee).token)
      .post(`/cards/${cardId}/${step}`)
      .send({
        operationId: uuidv7(),
        expectedVersion: version,
        contextRef: await refFor((reviewing ? s.reviewer : s.assignee).token, cardId, version),
        ...extra,
      });
    expect(response.status).toBe(200);
  }
}

const cancel = async (s: Setup, cardId: string) => {
  const response = await as(s.owner.token)
    .post(`/cards/${cardId}/cancel`)
    .send({
      operationId: uuidv7(),
      expectedVersion: (await cardState(cardId)).version,
      contextRef: await refFor(s.owner.token, cardId),
      reason: recordSecret(`R ${uuidv7()}`),
    });
  expect(response.status).toBe(200);
};

describe('a removed file (FR-22, System Design §5.4.3)', () => {
  it("an owner removes another person's file: REMOVED with its change, version + 1, the board revision kept, one anchor job, and the object kept", async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    const before = await cardState(cardId);
    const body = removeBody(before.version);
    const mark = logMark();
    const result = expectApplied(await remove(s.owner.token, file.attachmentId, body));
    expect(result).toEqual({ cardId, version: before.version + 1 });

    const [row] = await testDb().prisma.$queryRaw<Record<string, unknown>[]>`
      SELECT a.state::text AS state, ch.change_type::text AS "changeType",
             ch.actor_user_id AS actor, ch.base_card_version::integer AS base,
             ch.resulting_card_version::integer AS resulting, a.removed_change_id = ch.id AS named
        FROM attachments a JOIN card_changes ch ON ch.id = a.removed_change_id
       WHERE a.id = ${file.attachmentId}::uuid`;
    expect(row).toEqual({
      state: 'REMOVED',
      changeType: 'ATTACHMENT_REMOVED',
      actor: s.owner.userId,
      base: before.version,
      resulting: before.version + 1,
      named: true,
    });
    expect(await cardState(cardId)).toEqual({
      version: before.version + 1,
      boardRevision: before.boardRevision,
      active: 0,
      removed: 1,
      removalChanges: 1,
    });
    expect(await receiptOf(body.operationId)).toEqual({ status: 'APPLIED', code: 'OK' });

    // Retention (FR-22): the object stays, with its bytes.
    expect(await keysUnder(finalKey(cardId, file.attachmentId))).toEqual([
      finalKey(cardId, file.attachmentId),
    ]);
    expect((await bytesAt(finalKey(cardId, file.attachmentId))).equals(file.bytes)).toBe(true);

    const jobs = await testDb().prisma.$queryRaw<{ payload: unknown }[]>`
      SELECT j.payload FROM jobs j JOIN card_changes ch ON ch.id::text = j.payload ->> 'changeId'
       WHERE ch.card_id = ${cardId}::uuid AND ch.change_type = 'ATTACHMENT_REMOVED'
         AND j.type = 'VERIFY_CHANGE_ANCHOR'`;
    expect(jobs).toHaveLength(1);
    expect(JSON.stringify(jobs)).not.toContain(file.name);
    const [anchored] = await testDb().prisma.$queryRaw<{ hours: number }[]>`
      SELECT extract(epoch FROM dispute_closes_at - persisted_at)::integer / 3600 AS hours
        FROM card_changes WHERE card_id = ${cardId}::uuid AND change_type = 'ATTACHMENT_REMOVED'`;
    expect(anchored?.hours).toBe(168);

    expect(logged('card.command', mark)).toEqual([
      expect.objectContaining({
        level: INFO,
        command: 'attachment.remove',
        status: 'APPLIED',
        code: 'OK',
        userId: s.owner.userId,
        cardId,
        attachmentId: file.attachmentId,
        operationId: body.operationId,
      }),
    ]);
  });

  it.each(['assignee', 'reviewer'] as const)('the %s removes a file they uploaded', async (who) => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s[who], cardId);
    const { version } = await cardState(cardId);
    expectApplied(await remove(s[who].token, file.attachmentId, removeBody(version)));
    expect(await stateOf(file.attachmentId)).toMatchObject({ state: 'REMOVED' });
    expect(await cardState(cardId)).toMatchObject({ version: version + 1, active: 0 });
  });

  // Both people the rule binds, each against the others' uploads.
  it.each([
    ['assignee', 'reviewer'],
    ['assignee', 'owner'],
    ['reviewer', 'assignee'],
    ['reviewer', 'owner'],
  ] as const)(
    "the %s removing the %s's upload answers 403, stored (FR-22)",
    async (remover, uploader) => {
      const s = await setup();
      const cardId = await newCard(s);
      const file = await addFile(s[uploader], cardId);
      const before = await cardState(cardId);
      const body = removeBody(before.version);
      await expectStoredRefusal(
        await remove(s[remover].token, file.attachmentId, body),
        body,
        'FORBIDDEN',
        403,
        cardId,
        before,
      );
      expect(await stateOf(file.attachmentId)).toMatchObject({ state: 'ACTIVE' });
    },
  );

  it("a replaced uploader loses the right to remove their own file (FR-21), and the new assignee cannot remove the old one's", async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    const replacement = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
    await fixtureClient().query('UPDATE cards SET assignee_user_id = $2 WHERE id = $1', [
      cardId,
      replacement.userId,
    ]);
    const before = await cardState(cardId);
    for (const caller of [s.assignee, replacement]) {
      const body = removeBody(before.version);
      await expectStoredRefusal(
        await remove(caller.token, file.attachmentId, body),
        body,
        'FORBIDDEN',
        403,
        cardId,
        before,
      );
    }
    expectApplied(await remove(s.owner.token, file.attachmentId, removeBody(before.version)));
  });

  it("a card's removed file leaves the detail and stays in the history, named with its state now", async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const kept = await addFile(s.reviewer, cardId);
    const gone = await addFile(s.assignee, cardId);
    const { version } = await cardState(cardId);
    expectApplied(await remove(s.owner.token, gone.attachmentId, removeBody(version)));

    const detail = detailEnvelope.parse((await as(s.owner.token).get(`/cards/${cardId}`)).body);
    expect(detail.data.attachments.map((file) => file.id)).toEqual([kept.attachmentId]);
    const history = await as(s.owner.token).get(`/cards/${cardId}/changes`);
    const items = (history.body as { data: { changeType: string; attachment: unknown }[] }).data;
    const removal = items.find((item) => item.changeType === 'ATTACHMENT_REMOVED');
    expect(removal?.attachment).toEqual({
      id: gone.attachmentId,
      filename: gone.name,
      sizeBytes: gone.bytes.length,
      contentType: 'text/plain',
      state: 'REMOVED',
    });
  });

  it('a duplicate of an applied removal answers its stored outcome and removes once', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    const body = removeBody((await cardState(cardId)).version);
    const first = expectApplied(await remove(s.owner.token, file.attachmentId, body));
    const second = expectApplied(await remove(s.owner.token, file.attachmentId, body));
    expect(second).toEqual(first);
    expect(await cardState(cardId)).toMatchObject({ version: first.version, removalChanges: 1 });
  });
});

describe('every caller of the authorization matrix (FR-10, FR-22)', () => {
  // The last column: whether the answer is stored. The read check runs before the receipt.
  const REMOVE: Record<WorkspaceActorState, [number, ErrorCode | 'OK', 'stored' | 'not stored']> = {
    none: [404, 'NOT_FOUND', 'not stored'],
    'organization member': [404, 'NOT_FOUND', 'not stored'],
    'deactivated organization member': [404, 'NOT_FOUND', 'not stored'],
    'ended in workspace': [404, 'NOT_FOUND', 'not stored'],
    'deactivated in workspace': [403, 'FORBIDDEN', 'not stored'],
    'deactivated in organization': [403, 'FORBIDDEN', 'not stored'],
    'workspace member': [403, 'FORBIDDEN', 'stored'],
    'workspace owner': [200, 'OK', 'stored'],
    'organization owner': [403, 'FORBIDDEN', 'stored'],
    'other workspace owner': [404, 'NOT_FOUND', 'not stored'],
  };

  it.each(WORKSPACE_ACTOR_STATES)('a caller who is %s gets the cell', async (state) => {
    const s = await setup();
    const caller = await workspaceActorIn(s.workspaceId, s.organizationId, state);
    const [status, code, stored] = REMOVE[state];
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    const before = await cardState(cardId);
    const body = removeBody(before.version);
    const response = await remove(caller.token, file.attachmentId, body);
    if (code === 'OK') {
      expectApplied(response);
      return;
    }
    expectError(response, code, status);
    expect(await receiptOf(body.operationId)).toEqual(
      stored === 'stored' ? { status: 'REJECTED', code } : undefined,
    );
    expect(await cardState(cardId)).toEqual(before);
    expect(await stateOf(file.attachmentId)).toMatchObject({ state: 'ACTIVE' });
  });

  it('an unknown file answers 404, no session 401 and an unverified account 403', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    const { version } = await cardState(cardId);
    expectError(await remove(s.owner.token, uuidv7(), removeBody(version)), 'NOT_FOUND', 404);
    const unverified = await account();
    const contextRef = await refFor(s.owner.token, cardId, version);
    const send = (agent: ReturnType<typeof api>) =>
      agent
        .post(`/attachments/${file.attachmentId}/remove`)
        .send({ ...removeBody(version), contextRef });
    expectError(await send(api()), 'UNAUTHENTICATED', 401);
    expectError(
      await send(api()).set('Cookie', cookie(unverified.token)),
      'EMAIL_NOT_VERIFIED',
      403,
    );
    expect(await stateOf(file.attachmentId)).toMatchObject({ state: 'ACTIVE' });
  });
});

describe('the card', () => {
  it.each([
    ['AWAITING_REVIEW', ['start', 'submit']],
    ['IN_REVIEW', ['start', 'submit', 'begin-review']],
    ['DONE', ['start', 'submit', 'begin-review', 'approve']],
    ['CANCELLED', []],
  ] as const)(
    'a card %s answers ATTACHMENTS_LOCKED at its current version to the owner and the uploader (FR-22, AC-11)',
    async (status, steps) => {
      const s = await setup();
      const cardId = await newCard(s);
      const file = await addFile(s.assignee, cardId);
      if (status === 'CANCELLED') await cancel(s, cardId);
      else await walk(s, cardId, steps);
      const before = await cardState(cardId);
      for (const who of ['owner', 'assignee'] as const) {
        const body = removeBody(before.version);
        await expectStoredRefusal(
          await remove(s[who].token, file.attachmentId, body),
          body,
          'ATTACHMENTS_LOCKED',
          409,
          cardId,
          before,
        );
      }
    },
  );

  it('a revision request back to IN_PROGRESS opens the card to removals again (AC-11)', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    await walk(s, cardId, ['start', 'submit', 'begin-review', 'request-revision']);
    const { version } = await cardState(cardId);
    expectApplied(await remove(s.assignee.token, file.attachmentId, removeBody(version)));
  });

  it('a card with an assignment on hold answers ASSIGNMENT_ON_HOLD, stored (FR-20)', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    await makeEligible(s.reviewer, false);
    const before = await cardState(cardId);
    const body = removeBody(before.version);
    await expectStoredRefusal(
      await remove(s.owner.token, file.attachmentId, body),
      body,
      'ASSIGNMENT_ON_HOLD',
      409,
      cardId,
      before,
    );
  });

  it('an archived board answers BOARD_ARCHIVED and a pending workspace WORKSPACE_NOT_ACTIVE, stored', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    await fixtureClient().query(
      `UPDATE boards SET status = 'ARCHIVED', archived_at = now(), archived_by_user_id = $2
        WHERE id = $1`,
      [s.boardId, s.owner.userId],
    );
    const before = await cardState(cardId);
    const archived = removeBody(before.version);
    await expectStoredRefusal(
      await remove(s.owner.token, file.attachmentId, archived),
      archived,
      'BOARD_ARCHIVED',
      409,
      cardId,
      before,
    );
    await fixtureClient().query(
      `UPDATE workspaces SET status = 'PENDING_ACTIVATION', activated_at = NULL WHERE id = $1`,
      [s.workspaceId],
    );
    const pending = removeBody(before.version);
    await expectStoredRefusal(
      await remove(s.owner.token, file.attachmentId, pending),
      pending,
      'WORKSPACE_NOT_ACTIVE',
      409,
      cardId,
      before,
    );
  });

  it('AC-29: from five files, removing one frees its slot, and a finalization takes it; five stay active', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const first = await addFile(s.assignee, cardId);
    for (let index = 0; index < 4; index += 1) await insertAttachment(fixtureClient(), { cardId });
    expect(await cardState(cardId)).toMatchObject({ active: 5 });
    expectApplied(
      await remove(
        s.owner.token,
        first.attachmentId,
        removeBody((await cardState(cardId)).version),
      ),
    );
    expect(await cardState(cardId)).toMatchObject({ active: 4, removed: 1 });
    await addFile(s.reviewer, cardId);
    expect(await cardState(cardId)).toMatchObject({ active: 5, removed: 1 });
  });
});

describe('a file that is not active', () => {
  // System Design §4.8.2 step 4: a second removal from the same base overlaps the first removal,
  // which is still disputable, so it is recorded as an objection of the card's case. The later base
  // is judged first here: once a case is open, the freeze answers before the file's own state.
  it('a second removal from the same base is recorded against the first, from a later base ATTACHMENT_NOT_ACTIVE', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    const base = (await cardState(cardId)).version;
    expectApplied(await remove(s.owner.token, file.attachmentId, removeBody(base)));
    const before = await cardState(cardId);

    const laterBase = removeBody(before.version);
    await expectStoredRefusal(
      await remove(s.owner.token, file.attachmentId, laterBase),
      laterBase,
      'ATTACHMENT_NOT_ACTIVE',
      409,
      cardId,
      before,
    );
    const sameBase = removeBody(base);
    const data = expectRecorded(await remove(s.owner.token, file.attachmentId, sameBase));
    expect(data).toMatchObject({ cardId, version: before.version });
    expect(await objectionOf(fixtureClient(), data.objectionId)).toMatchObject({
      kind: 'CONFLICT_PROPOSAL',
      targetType: 'ATTACHMENT_REMOVED',
      targetFinality: 'UNDER_CASE',
      proposed: { command: 'attachment.remove', expectedVersion: base },
    });
    // An open case is summary-visible: the board revision advances once (System Design §4.8.3).
    expect(await cardState(cardId)).toEqual({ ...before, boardRevision: before.boardRevision + 1 });
    expect(await receiptOf(sameBase.operationId)).toEqual({
      status: 'DISPUTE_RECORDED',
      code: 'DISPUTE_RECORDED',
    });
  });

  it('a purged file answers ATTACHMENT_NOT_ACTIVE like a removed one', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const removedChangeId = await insertCardChange(fixtureClient(), {
      cardId,
      changeType: 'ATTACHMENT_REMOVED',
    });
    const { attachmentId } = await insertAttachment(fixtureClient(), {
      cardId,
      state: 'PURGED',
      removedChangeId,
      purgedAt: new Date(),
    });
    const before = await cardState(cardId);
    const body = removeBody(before.version);
    await expectStoredRefusal(
      await remove(s.owner.token, attachmentId, body),
      body,
      'ATTACHMENT_NOT_ACTIVE',
      409,
      cardId,
      before,
    );
  });
});

// Each test fails two checks at once; the answer is the earlier one in the receipt's order: the
// remover's authority, the workspace and board, the hold, the status (read at the command's base
// before the stale rule), the stale rule, then whether the file is still active.
describe('the order of the checks', () => {
  async function expectFirst(
    cardId: string,
    caller: WorkspaceActor,
    attachmentId: string,
    expectedVersion: number,
    code: ErrorCode,
    status: number,
  ): Promise<void> {
    const before = await cardState(cardId);
    const body = removeBody(expectedVersion);
    await expectStoredRefusal(
      await remove(caller.token, attachmentId, body),
      body,
      code,
      status,
      cardId,
      before,
    );
  }

  it('the authority before an archived board: FORBIDDEN', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.reviewer, cardId);
    await fixtureClient().query(
      `UPDATE boards SET status = 'ARCHIVED', archived_at = now(), archived_by_user_id = $2
        WHERE id = $1`,
      [s.boardId, s.owner.userId],
    );
    await expectFirst(
      cardId,
      s.assignee,
      file.attachmentId,
      (await cardState(cardId)).version,
      'FORBIDDEN',
      403,
    );
  });

  it('the hold before a version the card never had: ASSIGNMENT_ON_HOLD', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    await makeEligible(s.reviewer, false);
    await expectFirst(cardId, s.owner, file.attachmentId, 99, 'ASSIGNMENT_ON_HOLD', 409);
  });

  it('a version the card never had before a locked status: STALE_REFRESH', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    await cancel(s, cardId);
    await expectFirst(cardId, s.owner, file.attachmentId, 99, 'STALE_REFRESH', 409);
  });

  // Step 4: valid at its base (files allowed) and invalid now only because of the submission that
  // locked them, so the submission is the change it conflicts with.
  it('a base open when the card locked is recorded against the status change that locked it', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    await walk(s, cardId, ['start']);
    const base = (await cardState(cardId)).version;
    await walk(s, cardId, ['submit']);
    const before = await cardState(cardId);
    const data = expectRecorded(await remove(s.owner.token, file.attachmentId, removeBody(base)));
    expect(await objectionOf(fixtureClient(), data.objectionId)).toMatchObject({
      kind: 'CONFLICT_PROPOSAL',
      targetType: 'SUBMITTED',
    });
    // An open case is summary-visible: the board revision advances once (System Design §4.8.3).
    expect(await cardState(cardId)).toEqual({ ...before, boardRevision: before.boardRevision + 1 });
  });

  it('a base already locked, behind a later status change, answers ATTACHMENTS_LOCKED, not STALE_REFRESH', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    await walk(s, cardId, ['start', 'submit']);
    const base = (await cardState(cardId)).version;
    await walk(s, cardId, ['begin-review']);
    await expectFirst(cardId, s.owner, file.attachmentId, base, 'ATTACHMENTS_LOCKED', 409);
  });

  it('a base already locked, on a card open again, with the file unchanged since, applies on the current state (step 3)', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    await walk(s, cardId, ['start', 'submit']);
    const base = (await cardState(cardId)).version;
    await walk(s, cardId, ['begin-review', 'request-revision']);
    const { version } = await cardState(cardId);
    expect(expectApplied(await remove(s.owner.token, file.attachmentId, removeBody(base)))).toEqual(
      { cardId, version: version + 1 },
    );
    expect(await stateOf(file.attachmentId)).toMatchObject({ state: 'REMOVED' });
  });

  it('a base already locked before the stale rule: a change of the same file since, on a card locked again, answers ATTACHMENTS_LOCKED', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    await walk(s, cardId, ['start', 'submit']);
    const base = (await cardState(cardId)).version;
    await walk(s, cardId, ['begin-review', 'request-revision']);
    expectApplied(
      await remove(s.owner.token, file.attachmentId, removeBody((await cardState(cardId)).version)),
    );
    await walk(s, cardId, ['submit']);
    await expectFirst(cardId, s.owner, file.attachmentId, base, 'ATTACHMENTS_LOCKED', 409);
  });

  it('the classification before a file that is no longer active: recorded, not ATTACHMENT_NOT_ACTIVE', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    const base = (await cardState(cardId)).version;
    expectApplied(await remove(s.owner.token, file.attachmentId, removeBody(base)));
    const data = expectRecorded(await remove(s.owner.token, file.attachmentId, removeBody(base)));
    expect(await objectionOf(fixtureClient(), data.objectionId)).toMatchObject({
      targetType: 'ATTACHMENT_REMOVED',
    });
  });
});

describe('step 3 of System Design §4.8.2: the write set is the removed file', () => {
  it("a removal based before an owner's title edit applies on the current state", async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    const base = (await cardState(cardId)).version;
    const edit = await as(s.owner.token)
      .patch(`/cards/${cardId}`)
      .send({
        operationId: uuidv7(),
        expectedVersion: base,
        contextRef: await refFor(s.owner.token, cardId, base),
        title: recordSecret(`T ${uuidv7()}`),
      });
    expect(edit.status).toBe(200);
    expect(
      expectApplied(await remove(s.assignee.token, file.attachmentId, removeBody(base))),
    ).toEqual({
      cardId,
      version: base + 2,
    });
  });

  it('a removal of file A and a finalization of file B from one base both apply, in either order', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const a = await addFile(s.assignee, cardId);
    const b = await addFile(s.reviewer, cardId);
    const c = await storedFile(s.reviewer, cardId);
    const d = await storedFile(s.assignee, cardId);

    const first = (await cardState(cardId)).version;
    expectApplied(await remove(s.owner.token, a.attachmentId, removeBody(first)));
    expect((await finalizeAt(s.reviewer, cardId, c, first)).status).toBe(200);

    const second = (await cardState(cardId)).version;
    expect((await finalizeAt(s.assignee, cardId, d, second)).status).toBe(200);
    expectApplied(await remove(s.owner.token, b.attachmentId, removeBody(second)));
    expect(await cardState(cardId)).toMatchObject({ active: 2, removed: 2 });
  });
});

describe('the request', () => {
  it('refuses a malformed body or ID with 400 on its field, storing nothing', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    const good = removeBody(0);
    for (const [body, fields] of [
      [{ operationId: uuidv7() }, ['body.expectedVersion']],
      [{ ...good, expectedVersion: -1 }, ['body.expectedVersion']],
      [{ expectedVersion: 0 }, ['body.operationId']],
      [{ ...good, uploadAttemptId: uuidv7() }, ['body.uploadAttemptId']],
    ] as const) {
      expectFields(await remove(s.owner.token, file.attachmentId, body), [...fields]);
    }
    expectFields(await remove(s.owner.token, 'x', good), ['params.attachmentId']);
    expect(await stateOf(file.attachmentId)).toMatchObject({ state: 'ACTIVE' });
  });

  it('counts against card.write: a full limiter answers 429 and stores nothing', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    // A member who has written nothing yet: the limit is counted before the card is read.
    const caller = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
    for (let count = 0; count < 600; count += 1) {
      rateLimiter().consume('card.write', caller.userId, 600, 3600);
    }
    const body = removeBody((await cardState(cardId)).version);
    expectLimited(await remove(caller.token, file.attachmentId, body), 3600);
    expect(await receiptOf(body.operationId)).toBeUndefined();
    expect(await stateOf(file.attachmentId)).toMatchObject({ state: 'ACTIVE' });
  });

  it('a refusal is logged with its code and the file ID, and no filename', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.reviewer, cardId);
    const mark = logMark();
    const body = removeBody((await cardState(cardId)).version);
    expectError(await remove(s.assignee.token, file.attachmentId, body), 'FORBIDDEN', 403);
    const [line] = logged('card.command', mark);
    expect(line).toMatchObject({
      level: WARN,
      command: 'attachment.remove',
      status: 'REJECTED',
      code: 'FORBIDDEN',
      cardId,
      attachmentId: file.attachmentId,
    });
  });

  it('an unknown file is logged too, with its ID and no card', async () => {
    const s = await setup();
    const mark = logMark();
    const unknown = uuidv7();
    const body = removeBody(0);
    expectError(await remove(s.owner.token, unknown, body), 'NOT_FOUND', 404);
    const [line] = logged('card.command', mark);
    expect(line).toMatchObject({
      level: WARN,
      command: 'attachment.remove',
      status: null,
      code: 'NOT_FOUND',
      attachmentId: unknown,
      operationId: body.operationId,
    });
    expect(line).not.toHaveProperty('cardId');
  });

  it('the path table row: no board revision, the board shared and the card FOR UPDATE', () => {
    expect(CARD_PATHS['attachment.remove'].advancesBoardRevision).toBe(false);
    expect(CARD_PATHS['attachment.remove'].locks.slice(-2)).toEqual([
      { level: 'board', table: 'boards', mode: 'SHARE' },
      { level: 'card', table: 'cards', mode: 'UPDATE' },
    ]);
  });
});

it('no filename and no file content reaches a log line or a receipt', async () => {
  expectNoSecretLogged();
  const refs = await testDb().prisma.$queryRaw<{ ref: string }[]>`
    SELECT COALESCE(result_ref::text, '') AS ref FROM operation_receipts
     WHERE command_type = 'attachment.remove'`;
  expect(refs.length).toBeGreaterThan(5);
  for (const { ref } of refs) expect(ref).not.toMatch(/file-|Notes /);
});

describe('a duplicate removal from a remover who lost read access (System Design §4.3, D-13)', () => {
  it('meets the read rule, not the stored outcome', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    const body = removeBody((await cardState(cardId)).version);
    expectApplied(await remove(s.assignee.token, file.attachmentId, body));
    const receipt = await receiptOf(body.operationId);
    const after = await cardState(cardId);
    await fixtureClient().query(
      `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now()
        WHERE id = $1`,
      [s.assignee.workspaceEpisodeId],
    );
    expectError(await remove(s.assignee.token, file.attachmentId, body), 'FORBIDDEN', 403);
    expect(await receiptOf(body.operationId)).toEqual(receipt);
    expect(await cardState(cardId)).toEqual(after);
  });
});
