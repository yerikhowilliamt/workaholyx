// Upload finalization through HTTP on real PostgreSQL and the Compose MinIO (FR-22, System Design
// §5.2, §4.8.2, §4.8.3): the caller's stored upload attempt is copied to
// `attachments/cards/{cardId}/{attachmentId}` before the transaction, then registered under the
// card lock as an ACTIVE file whose ID is the attempt's, with one ATTACHMENT_ADDED change, the card
// version advanced and the board revision kept; the temporary object is deleted after COMMIT.
// Refusals past the read check are stored as REJECTED; a refusal deletes no object. Attempts made
// for a caller the upload route would refuse are inserted as fixtures with their temporary object.
// Filenames and file contents are recorded secrets: none may reach a log line, a receipt or a job.
import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import {
  cardDetailSchema,
  type ErrorCode,
  finalizeAttachmentResultSchema,
  successEnvelopeSchema,
  uploadAttemptResultSchema,
} from '@workaholyx/contracts';
import type { Response } from 'supertest';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { StorageService } from '../../src/common/storage/storage.service';
import { CARD_PATHS } from '../support/card-paths';
import {
  cardContextRef,
  insertAttachment,
  insertBoard,
  insertCardChange,
  insertUploadAttempt,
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

const resultEnvelope = successEnvelopeSchema(finalizeAttachmentResultSchema);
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

const filename = (): string => recordSecret(`file-${uuidv7()}.txt`);
const notes = (): Buffer => Buffer.from(`${recordSecret(`Notes ${uuidv7()}`)}\nline two\n`, 'utf8');

/** Uploads through the route; answers the attempt ID, its bytes and its name. */
async function upload(
  actor: WorkspaceActor,
  cardId: string,
): Promise<{ attemptId: string; bytes: Buffer; name: string }> {
  const bytes = notes();
  const name = filename();
  const response = await as(actor.token)
    .post(`/cards/${cardId}/upload-attempts`)
    .query({ filename: name })
    .set('Content-Type', 'application/octet-stream')
    .send(bytes);
  expect(response.status).toBe(200);
  return { attemptId: uploadEnvelope.parse(response.body).data.uploadAttemptId, bytes, name };
}

/**
 * A STORED attempt of `userId` with its temporary object, as the upload route leaves one, for a
 * caller or a card state the route would refuse.
 */
async function storedAttempt(
  userId: string,
  cardId: string,
  overrides: { status?: 'STORED' | 'REJECTED'; expiresAt?: Date } = {},
): Promise<string> {
  const { uploadAttemptId } = await insertUploadAttempt(fixtureClient(), {
    cardId,
    actorUserId: userId,
    declaredFilename: filename(),
    status: overrides.status ?? 'STORED',
    expiresAt: overrides.expiresAt,
  });
  await appGet(StorageService).put(
    `uploads/cards/${cardId}/${uploadAttemptId}`,
    notes(),
    'text/plain',
  );
  return uploadAttemptId;
}

const finalizeBody = (uploadAttemptId: string, expectedVersion = 0) => ({
  operationId: uuidv7(),
  expectedVersion,
  uploadAttemptId,
});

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

// A retry of a command must carry the token of its first send, as a client resending the same
// request does: a fresh token is a different request body, which the receipt refuses.
const sentRefs = new Map<string, string>();

const finalize = async (
  token: string,
  cardId: string,
  body: { operationId?: string; expectedVersion?: number; [field: string]: unknown },
) => {
  const key = `${token}:${body.operationId ?? ''}`;
  const contextRef = sentRefs.get(key) ?? (await refFor(token, cardId, body.expectedVersion));
  sentRefs.set(key, contextRef);
  return as(token)
    .post(`/cards/${cardId}/attachments`)
    .send({ ...body, contextRef });
};

function expectApplied(response: Response): {
  cardId: string;
  version: number;
  attachmentId: string;
} {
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
const temporaryKey = (cardId: string, attemptId: string) => `uploads/cards/${cardId}/${attemptId}`;

interface CardState {
  readonly version: number;
  readonly boardRevision: number;
  readonly active: number;
  readonly added: number;
}

async function cardState(cardId: string): Promise<CardState> {
  const [row] = await testDb().prisma.$queryRaw<CardState[]>`
    SELECT c.version::integer AS version, b.board_revision::integer AS "boardRevision",
           (SELECT count(*)::integer FROM attachments a
             WHERE a.card_id = c.id AND a.state = 'ACTIVE') AS active,
           (SELECT count(*)::integer FROM card_changes ch
             WHERE ch.card_id = c.id AND ch.change_type = 'ATTACHMENT_ADDED') AS added
      FROM cards c JOIN boards b ON b.id = c.board_id WHERE c.id = ${cardId}::uuid`;
  if (row === undefined) throw new Error('No such card.');
  return row;
}

async function receiptOf(
  operationId: string,
): Promise<{ status: string; code: string | null } | undefined> {
  const [row] = await testDb().prisma.$queryRaw<{ status: string; code: string | null }[]>`
    SELECT status::text AS status, outcome_code AS code
      FROM operation_receipts WHERE id = ${operationId}::uuid`;
  return row;
}

async function attemptStatus(attemptId: string): Promise<string | undefined> {
  const [row] = await testDb().prisma.$queryRaw<{ status: string }[]>`
    SELECT status::text AS status FROM upload_attempts WHERE id = ${attemptId}::uuid`;
  return row?.status;
}

/** Refused and stored: the receipt holds the code, and the card and its files are as before. */
async function expectStoredRefusal(
  response: Response,
  body: { operationId: string },
  code: ErrorCode,
  cardId: string,
  before: CardState,
): Promise<void> {
  expectError(response, code, 409);
  expect(await receiptOf(body.operationId)).toEqual({ status: 'REJECTED', code });
  expect(await cardState(cardId)).toEqual(before);
}

async function walk(
  s: Setup,
  cardId: string,
  steps: readonly ('start' | 'submit' | 'begin-review' | 'approve' | 'request-revision')[],
): Promise<void> {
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

describe('a finalized file (FR-22, System Design §5.2)', () => {
  it.each(['assignee', 'reviewer', 'owner'] as const)(
    'the %s finalizes their stored attempt: an ACTIVE file with the attempt ID at its final key, one change, version + 1, the board revision and the temporary object gone',
    async (who) => {
      const s = await setup();
      const cardId = await newCard(s);
      const { attemptId, bytes, name } = await upload(s[who], cardId);
      const before = await cardState(cardId);
      const body = finalizeBody(attemptId);
      const mark = logMark();
      const result = expectApplied(await finalize(s[who].token, cardId, body));
      expect(result).toEqual({ cardId, version: 1, attachmentId: attemptId });

      const [file] = await testDb().prisma.$queryRaw<Record<string, unknown>[]>`
        SELECT a.id, a.upload_attempt_id AS "attemptId", a.original_filename AS filename,
               a.content_type AS "contentType", a.size_bytes::integer AS "sizeBytes",
               a.object_key AS "objectKey", a.state::text AS state,
               ch.change_type::text AS "changeType", ch.actor_user_id AS actor,
               ch.base_card_version::integer AS base,
               ch.resulting_card_version::integer AS resulting
          FROM attachments a JOIN card_changes ch ON ch.id = a.added_change_id
         WHERE a.card_id = ${cardId}::uuid`;
      expect(file).toEqual({
        id: attemptId,
        attemptId,
        filename: name,
        contentType: 'text/plain',
        sizeBytes: bytes.length,
        objectKey: finalKey(cardId, attemptId),
        state: 'ACTIVE',
        changeType: 'ATTACHMENT_ADDED',
        actor: s[who].userId,
        base: 0,
        resulting: 1,
      });
      expect(await attemptStatus(attemptId)).toBe('FINALIZED');
      expect(await cardState(cardId)).toEqual({
        version: 1,
        boardRevision: before.boardRevision,
        active: 1,
        added: 1,
      });
      expect((await bytesAt(finalKey(cardId, attemptId))).equals(bytes)).toBe(true);
      expect(await keysUnder(`uploads/cards/${cardId}/`)).toEqual([]);
      expect(await receiptOf(body.operationId)).toEqual({ status: 'APPLIED', code: 'OK' });

      const jobs = await testDb().prisma.$queryRaw<{ payload: unknown }[]>`
        SELECT j.payload FROM jobs j JOIN card_changes ch ON ch.id::text = j.payload ->> 'changeId'
         WHERE ch.card_id = ${cardId}::uuid AND ch.change_type = 'ATTACHMENT_ADDED'
           AND j.type = 'VERIFY_CHANGE_ANCHOR'`;
      expect(jobs).toHaveLength(1);
      expect(JSON.stringify(jobs)).not.toContain(name);
      const [anchored] = await testDb().prisma.$queryRaw<{ hours: number }[]>`
        SELECT extract(epoch FROM dispute_closes_at - persisted_at)::integer / 3600 AS hours
          FROM card_changes WHERE card_id = ${cardId}::uuid AND change_type = 'ATTACHMENT_ADDED'`;
      expect(anchored?.hours).toBe(168);

      expect(logged('card.command', mark)).toEqual([
        expect.objectContaining({
          level: INFO,
          command: 'attachment.finalize',
          status: 'APPLIED',
          code: 'OK',
          userId: s[who].userId,
          cardId,
          attachmentId: attemptId,
          operationId: body.operationId,
        }),
      ]);
    },
  );

  it('the card detail lists the active files, oldest first, with their uploader and time; the history names each file', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const first = await upload(s.assignee, cardId);
    expectApplied(await finalize(s.assignee.token, cardId, finalizeBody(first.attemptId, 0)));
    const second = await upload(s.owner, cardId);
    expectApplied(await finalize(s.owner.token, cardId, finalizeBody(second.attemptId, 1)));

    const times = await testDb().prisma.$queryRaw<{ id: string; at: Date }[]>`
      SELECT a.id, ch.persisted_at AS at FROM attachments a
        JOIN card_changes ch ON ch.id = a.added_change_id
       WHERE a.card_id = ${cardId}::uuid ORDER BY ch.sequence`;
    const detail = detailEnvelope.parse((await as(s.reviewer.token).get(`/cards/${cardId}`)).body);
    expect(detail.data.attachments).toEqual([
      {
        id: first.attemptId,
        filename: first.name,
        sizeBytes: first.bytes.length,
        contentType: 'text/plain',
        uploader: { id: s.assignee.userId, name: expect.any(String) as string },
        uploadedAt: times[0]?.at.toISOString(),
      },
      {
        id: second.attemptId,
        filename: second.name,
        sizeBytes: second.bytes.length,
        contentType: 'text/plain',
        uploader: { id: s.owner.userId, name: expect.any(String) as string },
        uploadedAt: times[1]?.at.toISOString(),
      },
    ]);

    const history = await as(s.reviewer.token).get(`/cards/${cardId}/changes`);
    expect(history.status).toBe(200);
    const items = (history.body as { data: { changeType: string; attachment: unknown }[] }).data;
    expect(items.map(({ changeType, attachment }) => ({ changeType, attachment }))).toEqual([
      { changeType: 'CREATED', attachment: null },
      {
        changeType: 'ATTACHMENT_ADDED',
        attachment: {
          id: first.attemptId,
          filename: first.name,
          sizeBytes: first.bytes.length,
          contentType: 'text/plain',
          state: 'ACTIVE',
        },
      },
      {
        changeType: 'ATTACHMENT_ADDED',
        attachment: {
          id: second.attemptId,
          filename: second.name,
          sizeBytes: second.bytes.length,
          contentType: 'text/plain',
          state: 'ACTIVE',
        },
      },
    ]);
  });

  it('the history names a removed file with its state now, and the detail lists only active files', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const { attemptId } = await upload(s.assignee, cardId);
    expectApplied(await finalize(s.assignee.token, cardId, finalizeBody(attemptId)));
    const { attachmentId, removedChangeId } = await (async () => {
      const [change] = await testDb().prisma.$queryRaw<{ id: string }[]>`
        INSERT INTO card_changes (id, card_id, sequence, change_type, actor_user_id,
                                  base_card_version, resulting_card_version, persisted_at,
                                  dispute_closes_at, finality)
        VALUES (${uuidv7()}::uuid, ${cardId}::uuid, 3, 'ATTACHMENT_REMOVED',
                ${s.owner.userId}::uuid, 1, 2, now(), now(), 'OPEN')
        RETURNING id`;
      return { attachmentId: attemptId, removedChangeId: change?.id ?? '' };
    })();
    await fixtureClient().query(
      `UPDATE attachments SET state = 'REMOVED', removed_change_id = $2 WHERE id = $1`,
      [attachmentId, removedChangeId],
    );
    const detail = detailEnvelope.parse((await as(s.owner.token).get(`/cards/${cardId}`)).body);
    expect(detail.data.attachments).toEqual([]);
    const history = await as(s.owner.token).get(`/cards/${cardId}/changes`);
    const items = (history.body as { data: { changeType: string; attachment: unknown }[] }).data;
    expect(
      items.slice(1).map(({ changeType, attachment }) => ({ changeType, attachment })),
    ).toEqual(
      ['ATTACHMENT_ADDED', 'ATTACHMENT_REMOVED'].map((changeType) => ({
        changeType,
        attachment: expect.objectContaining({ id: attachmentId, state: 'REMOVED' }) as unknown,
      })),
    );
  });
});

describe('every caller of the authorization matrix (FR-10, FR-22)', () => {
  // The last column: whether the answer is stored. The read check runs before the receipt.
  const FINALIZE: Record<WorkspaceActorState, [number, ErrorCode | 'OK', 'stored' | 'not stored']> =
    {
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
    const [status, code, stored] = FINALIZE[state];
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(caller.userId, cardId);
    const before = await cardState(cardId);
    const body = finalizeBody(attemptId);
    const response = await finalize(caller.token, cardId, body);
    if (code === 'OK') {
      expectApplied(response);
      return;
    }
    expectError(response, code, status);
    expect(await receiptOf(body.operationId)).toEqual(
      stored === 'stored' ? { status: 'REJECTED', code } : undefined,
    );
    expect(await cardState(cardId)).toEqual(before);
    expect(await attemptStatus(attemptId)).toBe('STORED');
    // A refusal deletes nothing: the temporary object stays.
    expect(await keysUnder(temporaryKey(cardId, attemptId))).toEqual([
      temporaryKey(cardId, attemptId),
    ]);
  });

  it('an unknown card answers 404, no session 401 and an unverified account 403', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.assignee.userId, cardId);
    expectError(
      await finalize(s.assignee.token, uuidv7(), finalizeBody(attemptId)),
      'NOT_FOUND',
      404,
    );
    const unverified = await account();
    const contextRef = await refFor(s.assignee.token, cardId);
    const send = (agent: ReturnType<typeof api>) =>
      agent.post(`/cards/${cardId}/attachments`).send({ ...finalizeBody(attemptId), contextRef });
    expectError(await send(api()), 'UNAUTHENTICATED', 401);
    expectError(
      await send(api()).set('Cookie', cookie(unverified.token)),
      'EMAIL_NOT_VERIFIED',
      403,
    );
    expect(await attemptStatus(attemptId)).toBe('STORED');
  });

  it("another actor's attempt answers 404 as if it did not exist: no copy, no receipt", async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const { attemptId } = await upload(s.assignee, cardId);
    const before = await cardState(cardId);
    for (const other of [s.owner, s.reviewer]) {
      const body = finalizeBody(attemptId);
      expectError(await finalize(other.token, cardId, body), 'NOT_FOUND', 404);
      expect(await receiptOf(body.operationId)).toBeUndefined();
    }
    expectError(await finalize(s.owner.token, cardId, finalizeBody(uuidv7())), 'NOT_FOUND', 404);
    expect(await cardState(cardId)).toEqual(before);
    expect(await keysUnder(finalKey(cardId, attemptId))).toEqual([]);
  });

  it('a replaced assignee loses the right to finalize their own attempt (FR-21)', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const { attemptId } = await upload(s.assignee, cardId);
    const replacement = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
    await fixtureClient().query('UPDATE cards SET assignee_user_id = $2 WHERE id = $1', [
      cardId,
      replacement.userId,
    ]);
    const before = await cardState(cardId);
    const body = finalizeBody(attemptId);
    expectError(await finalize(s.assignee.token, cardId, body), 'FORBIDDEN', 403);
    expect(await receiptOf(body.operationId)).toEqual({ status: 'REJECTED', code: 'FORBIDDEN' });
    expect(await cardState(cardId)).toEqual(before);
  });
});

describe('the attempt', () => {
  it.each([
    ['expired', { expiresAt: new Date(Date.now() - 1000) }],
    ['rejected', { status: 'REJECTED' as const }],
  ])(
    'an %s attempt answers UPLOAD_ATTEMPT_UNUSABLE, stored, and is not copied',
    async (_, overrides) => {
      const s = await setup();
      const cardId = await newCard(s);
      const attemptId = await storedAttempt(s.assignee.userId, cardId, overrides);
      const before = await cardState(cardId);
      const body = finalizeBody(attemptId);
      await expectStoredRefusal(
        await finalize(s.assignee.token, cardId, body),
        body,
        'UPLOAD_ATTEMPT_UNUSABLE',
        cardId,
        before,
      );
      expect(await keysUnder(finalKey(cardId, attemptId))).toEqual([]);
    },
  );

  it('a finalized attempt answers UPLOAD_ATTEMPT_UNUSABLE to a new operation; its duplicate answers the stored outcome', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const { attemptId } = await upload(s.assignee, cardId);
    const body = finalizeBody(attemptId);
    const first = expectApplied(await finalize(s.assignee.token, cardId, body));
    const after = await cardState(cardId);
    expect(expectApplied(await finalize(s.assignee.token, cardId, body))).toEqual(first);
    expect(await cardState(cardId)).toEqual(after);
    const again = finalizeBody(attemptId, 1);
    await expectStoredRefusal(
      await finalize(s.assignee.token, cardId, again),
      again,
      'UPLOAD_ATTEMPT_UNUSABLE',
      cardId,
      after,
    );
    // From a base before its own finalization, the classification answers first: that change
    // wrote this file, so the command is recorded against it (System Design §4.8.2 step 4). The
    // attempt is not unusable for the objection, which proposes the finalization.
    const behind = finalizeBody(attemptId, 0);
    const recorded = expectRecorded(await finalize(s.assignee.token, cardId, behind));
    expect(await objectionOf(fixtureClient(), recorded.objectionId)).toMatchObject({
      kind: 'CONFLICT_PROPOSAL',
      targetType: 'ATTACHMENT_ADDED',
    });
    expect(await keysUnder(`attachments/cards/${cardId}/`)).toEqual([finalKey(cardId, attemptId)]);
  });

  it('an attempt ID in capitals names the same attempt, file and key', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const { attemptId } = await upload(s.assignee, cardId);
    expect(
      expectApplied(
        await finalize(s.assignee.token, cardId, finalizeBody(attemptId.toUpperCase())),
      ),
    ).toEqual({ cardId, version: 1, attachmentId: attemptId });
    expect(await keysUnder(`attachments/cards/${cardId}/`)).toEqual([finalKey(cardId, attemptId)]);
  });

  it("another card's attempt answers UPLOAD_ATTEMPT_UNUSABLE on this card and is not copied", async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const otherCardId = await newCard(s);
    const { attemptId } = await upload(s.assignee, otherCardId);
    const before = await cardState(cardId);
    const body = finalizeBody(attemptId);
    await expectStoredRefusal(
      await finalize(s.assignee.token, cardId, body),
      body,
      'UPLOAD_ATTEMPT_UNUSABLE',
      cardId,
      before,
    );
    expect(await keysUnder(`attachments/cards/${cardId}/`)).toEqual([]);
    expect(await keysUnder(`attachments/cards/${otherCardId}/`)).toEqual([]);
    expect(await attemptStatus(attemptId)).toBe('STORED');
  });

  it('a retry after a transaction that failed past the copy writes the same key and applies once: the file ID is the attempt ID', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const { attemptId, bytes } = await upload(s.assignee, cardId);
    let failed = false;
    useTransactionHooks({
      beforeCommit: ({ label }) => {
        if (label === 'attachment.finalize' && !failed) {
          failed = true;
          throw new Error('injected failure before COMMIT');
        }
      },
    });
    const body = finalizeBody(attemptId);
    expect((await finalize(s.assignee.token, cardId, body)).status).toBe(500);
    expect(failed).toBe(true);
    expect(await receiptOf(body.operationId)).toBeUndefined();
    expect(await cardState(cardId)).toMatchObject({ version: 0, active: 0, added: 0 });
    expect(await keysUnder(`attachments/cards/${cardId}/`)).toEqual([finalKey(cardId, attemptId)]);

    expect(expectApplied(await finalize(s.assignee.token, cardId, body))).toEqual({
      cardId,
      version: 1,
      attachmentId: attemptId,
    });
    expect(await keysUnder(`attachments/cards/${cardId}/`)).toEqual([finalKey(cardId, attemptId)]);
    expect((await bytesAt(finalKey(cardId, attemptId))).equals(bytes)).toBe(true);
    expect(await cardState(cardId)).toMatchObject({ version: 1, active: 1, added: 1 });
  });
});

describe('the card', () => {
  it.each([
    ['AWAITING_REVIEW', ['start', 'submit']],
    ['IN_REVIEW', ['start', 'submit', 'begin-review']],
    ['DONE', ['start', 'submit', 'begin-review', 'approve']],
    ['CANCELLED', []],
  ] as const)(
    'a card %s answers ATTACHMENTS_LOCKED at its current version to everyone who may upload, owners included (FR-22, AC-11)',
    async (status, steps) => {
      const s = await setup();
      const cardId = await newCard(s);
      const attempts = {
        owner: await storedAttempt(s.owner.userId, cardId),
        assignee: await storedAttempt(s.assignee.userId, cardId),
        reviewer: await storedAttempt(s.reviewer.userId, cardId),
      };
      if (status === 'CANCELLED') {
        const cancel = await as(s.owner.token)
          .post(`/cards/${cardId}/cancel`)
          .send({
            operationId: uuidv7(),
            expectedVersion: 0,
            contextRef: await refFor(s.owner.token, cardId, 0),
            reason: recordSecret(`R ${uuidv7()}`),
          });
        expect(cancel.status).toBe(200);
      } else {
        await walk(s, cardId, steps);
      }
      const before = await cardState(cardId);
      for (const who of ['owner', 'assignee', 'reviewer'] as const) {
        const body = finalizeBody(attempts[who], before.version);
        await expectStoredRefusal(
          await finalize(s[who].token, cardId, body),
          body,
          'ATTACHMENTS_LOCKED',
          cardId,
          before,
        );
      }
    },
  );

  it('a revision request back to IN_PROGRESS opens the card to files again (AC-11)', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.assignee.userId, cardId);
    await walk(s, cardId, ['start', 'submit', 'begin-review', 'request-revision']);
    const { version } = await cardState(cardId);
    const [row] = await testDb().prisma.$queryRaw<{ status: string }[]>`
      SELECT status::text AS status FROM cards WHERE id = ${cardId}::uuid`;
    expect(row?.status).toBe('IN_PROGRESS');
    expect(
      expectApplied(await finalize(s.assignee.token, cardId, finalizeBody(attemptId, version))),
    ).toMatchObject({ version: version + 1 });
  });

  it('a card with an assignment on hold answers ASSIGNMENT_ON_HOLD, stored (FR-20)', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.owner.userId, cardId);
    await makeEligible(s.reviewer, false);
    const before = await cardState(cardId);
    const body = finalizeBody(attemptId);
    await expectStoredRefusal(
      await finalize(s.owner.token, cardId, body),
      body,
      'ASSIGNMENT_ON_HOLD',
      cardId,
      before,
    );
  });

  it('an archived board answers BOARD_ARCHIVED and a pending workspace WORKSPACE_NOT_ACTIVE, stored', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.owner.userId, cardId);
    await fixtureClient().query(
      `UPDATE boards SET status = 'ARCHIVED', archived_at = now(), archived_by_user_id = $2
        WHERE id = $1`,
      [s.boardId, s.owner.userId],
    );
    const before = await cardState(cardId);
    const archived = finalizeBody(attemptId);
    await expectStoredRefusal(
      await finalize(s.owner.token, cardId, archived),
      archived,
      'BOARD_ARCHIVED',
      cardId,
      before,
    );
    await fixtureClient().query(
      `UPDATE workspaces SET status = 'PENDING_ACTIVATION', activated_at = NULL WHERE id = $1`,
      [s.workspaceId],
    );
    const pending = finalizeBody(attemptId);
    await expectStoredRefusal(
      await finalize(s.owner.token, cardId, pending),
      pending,
      'WORKSPACE_NOT_ACTIVE',
      cardId,
      before,
    );
  });

  it('a sixth file answers ATTACHMENT_LIMIT_REACHED, stored', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.assignee.userId, cardId);
    for (let index = 0; index < 5; index += 1) await insertAttachment(fixtureClient(), { cardId });
    const before = await cardState(cardId);
    const body = finalizeBody(attemptId);
    await expectStoredRefusal(
      await finalize(s.assignee.token, cardId, body),
      body,
      'ATTACHMENT_LIMIT_REACHED',
      cardId,
      before,
    );
    // The copy is left for the cleanup: a refusal never deletes an object.
    expect(await keysUnder(finalKey(cardId, attemptId))).toEqual([finalKey(cardId, attemptId)]);
    expect(await attemptStatus(attemptId)).toBe('STORED');
  });

  it('a removed file takes no slot: four active and two removed files leave the fifth slot free', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.assignee.userId, cardId);
    for (let index = 0; index < 4; index += 1) await insertAttachment(fixtureClient(), { cardId });
    for (let index = 0; index < 2; index += 1) {
      const removedChangeId = await insertCardChange(fixtureClient(), {
        cardId,
        changeType: 'ATTACHMENT_REMOVED',
      });
      await insertAttachment(fixtureClient(), { cardId, state: 'REMOVED', removedChangeId });
    }
    expectApplied(await finalize(s.assignee.token, cardId, finalizeBody(attemptId)));
    expect(await cardState(cardId)).toMatchObject({ active: 5 });
  });

  it('the cap is never stale: from a base before the fifth file, a sixth answers ATTACHMENT_LIMIT_REACHED', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const fifth = await storedAttempt(s.assignee.userId, cardId);
    const sixth = await storedAttempt(s.reviewer.userId, cardId);
    for (let index = 0; index < 4; index += 1) await insertAttachment(fixtureClient(), { cardId });
    expectApplied(await finalize(s.assignee.token, cardId, finalizeBody(fifth, 0)));
    const before = await cardState(cardId);
    const body = finalizeBody(sixth, 0);
    await expectStoredRefusal(
      await finalize(s.reviewer.token, cardId, body),
      body,
      'ATTACHMENT_LIMIT_REACHED',
      cardId,
      before,
    );
  });
});

// Each test fails two checks at once; the answer is the earlier one in the receipt's order: the
// uploader's authority, the workspace and board, the hold, a version above the card's, the status,
// the stale rule, the attempt, the free slot.
describe('the order of the checks', () => {
  const archive = (s: Setup) =>
    fixtureClient().query(
      `UPDATE boards SET status = 'ARCHIVED', archived_at = now(), archived_by_user_id = $2
        WHERE id = $1`,
      [s.boardId, s.owner.userId],
    );
  const cancel = async (s: Setup, cardId: string) => {
    const response = await as(s.owner.token)
      .post(`/cards/${cardId}/cancel`)
      .send({
        operationId: uuidv7(),
        expectedVersion: 0,
        contextRef: await refFor(s.owner.token, cardId, 0),
        reason: recordSecret(`R ${uuidv7()}`),
      });
    expect(response.status).toBe(200);
  };
  const expired = { expiresAt: new Date(Date.now() - 1000) };

  async function expectFirst(
    s: Setup,
    cardId: string,
    caller: WorkspaceActor,
    attemptId: string,
    expectedVersion: number,
    code: ErrorCode,
  ): Promise<void> {
    const before = await cardState(cardId);
    const body = finalizeBody(attemptId, expectedVersion);
    const response = await finalize(caller.token, cardId, body);
    if (code === 'FORBIDDEN') {
      expectError(response, code, 403);
      expect(await receiptOf(body.operationId)).toEqual({ status: 'REJECTED', code });
      expect(await cardState(cardId)).toEqual(before);
    } else {
      await expectStoredRefusal(response, body, code, cardId, before);
    }
  }

  it('the authority before an archived board: FORBIDDEN', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const member = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
    const attemptId = await storedAttempt(member.userId, cardId);
    await archive(s);
    await expectFirst(s, cardId, member, attemptId, 0, 'FORBIDDEN');
  });

  it('an archived board before the hold: BOARD_ARCHIVED', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.owner.userId, cardId);
    await makeEligible(s.reviewer, false);
    await archive(s);
    await expectFirst(s, cardId, s.owner, attemptId, 0, 'BOARD_ARCHIVED');
  });

  it('the hold before a version the card never had: ASSIGNMENT_ON_HOLD', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.owner.userId, cardId);
    await makeEligible(s.reviewer, false);
    await expectFirst(s, cardId, s.owner, attemptId, 7, 'ASSIGNMENT_ON_HOLD');
  });

  it('a version the card never had before a locked status: STALE_REFRESH', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.owner.userId, cardId);
    await cancel(s, cardId);
    await expectFirst(s, cardId, s.owner, attemptId, 7, 'STALE_REFRESH');
  });

  it('a status locked at the base too before an expired attempt: ATTACHMENTS_LOCKED', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.owner.userId, cardId, expired);
    await cancel(s, cardId);
    await expectFirst(s, cardId, s.owner, attemptId, 1, 'ATTACHMENTS_LOCKED');
  });

  it('a base already locked, behind a later status change, answers ATTACHMENTS_LOCKED, not STALE_REFRESH', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.assignee.userId, cardId);
    await walk(s, cardId, ['start', 'submit']);
    const base = (await cardState(cardId)).version;
    await walk(s, cardId, ['begin-review']);
    await expectFirst(s, cardId, s.assignee, attemptId, base, 'ATTACHMENTS_LOCKED');
  });

  it('a base already locked before the stale rule: a change of the same file since, on a card locked again, answers ATTACHMENTS_LOCKED', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(s, cardId, ['start', 'submit', 'begin-review']);
    const base = (await cardState(cardId)).version;
    await walk(s, cardId, ['request-revision']);
    const { attemptId } = await upload(s.assignee, cardId);
    const { version } = await cardState(cardId);
    expectApplied(await finalize(s.assignee.token, cardId, finalizeBody(attemptId, version)));
    await walk(s, cardId, ['submit']);
    await expectFirst(s, cardId, s.assignee, attemptId, base, 'ATTACHMENTS_LOCKED');
  });

  it('an expired attempt before a full card: UPLOAD_ATTEMPT_UNUSABLE', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.assignee.userId, cardId, expired);
    for (let index = 0; index < 5; index += 1) await insertAttachment(fixtureClient(), { cardId });
    await expectFirst(s, cardId, s.assignee, attemptId, 0, 'UPLOAD_ATTEMPT_UNUSABLE');
  });
});

describe('step 3 of System Design §4.8.2: the write set is the new file', () => {
  it("a finalization based before an owner's title edit applies on the current state", async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.assignee.userId, cardId);
    const edit = await as(s.owner.token)
      .patch(`/cards/${cardId}`)
      .send({
        operationId: uuidv7(),
        expectedVersion: 0,
        contextRef: await refFor(s.owner.token, cardId, 0),
        title: recordSecret(`T ${uuidv7()}`),
      });
    expect(edit.status).toBe(200);
    expect(
      expectApplied(await finalize(s.assignee.token, cardId, finalizeBody(attemptId, 0))),
    ).toEqual({ cardId, version: 2, attachmentId: attemptId });
    const [change] = await testDb().prisma.$queryRaw<{ base: number; resulting: number }[]>`
      SELECT base_card_version::integer AS base, resulting_card_version::integer AS resulting
        FROM card_changes WHERE card_id = ${cardId}::uuid AND change_type = 'ATTACHMENT_ADDED'`;
    expect(change).toEqual({ base: 0, resulting: 2 });
  });

  // Step 4: valid at its base (files allowed) and invalid now only because of the submission that
  // locked them, so the submission is the change it conflicts with. The attempt stays stored.
  it('a finalization based before a submit is recorded against the submission', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.assignee.userId, cardId);
    await walk(s, cardId, ['start']);
    const base = (await cardState(cardId)).version;
    await walk(s, cardId, ['submit']);
    const before = await cardState(cardId);
    const data = expectRecorded(
      await finalize(s.assignee.token, cardId, finalizeBody(attemptId, base)),
    );
    expect(await objectionOf(fixtureClient(), data.objectionId)).toMatchObject({
      kind: 'CONFLICT_PROPOSAL',
      targetType: 'SUBMITTED',
      proposed: { command: 'attachment.finalize', uploadAttemptId: attemptId },
    });
    // An open case is summary-visible: the board revision advances once (System Design §4.8.3).
    expect(await cardState(cardId)).toEqual({ ...before, boardRevision: before.boardRevision + 1 });
  });

  it('a version the card never had answers STALE_REFRESH', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.assignee.userId, cardId);
    const before = await cardState(cardId);
    const body = finalizeBody(attemptId, 7);
    await expectStoredRefusal(
      await finalize(s.assignee.token, cardId, body),
      body,
      'STALE_REFRESH',
      cardId,
      before,
    );
  });

  it('two finalizations of two files from one base both apply', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const a = await storedAttempt(s.assignee.userId, cardId);
    const b = await storedAttempt(s.reviewer.userId, cardId);
    expect(
      expectApplied(await finalize(s.assignee.token, cardId, finalizeBody(a, 0))).version,
    ).toBe(1);
    expect(
      expectApplied(await finalize(s.reviewer.token, cardId, finalizeBody(b, 0))).version,
    ).toBe(2);
    expect(await cardState(cardId)).toMatchObject({ version: 2, active: 2, added: 2 });
  });
});

describe('the request', () => {
  it('refuses a malformed body with 400 on its field, storing nothing', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.assignee.userId, cardId);
    for (const [body, fields] of [
      [{ operationId: uuidv7(), expectedVersion: 0 }, ['body.uploadAttemptId']],
      [{ ...finalizeBody(attemptId), uploadAttemptId: 'x' }, ['body.uploadAttemptId']],
      [{ ...finalizeBody(attemptId), expectedVersion: -1 }, ['body.expectedVersion']],
    ] as const) {
      expectFields(await finalize(s.assignee.token, cardId, body), [...fields]);
    }
    expect(await attemptStatus(attemptId)).toBe('STORED');
  });

  it('counts against card.write: a full limiter answers 429 and stores nothing', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.assignee.userId, cardId);
    for (let count = 0; count < 600; count += 1) {
      rateLimiter().consume('card.write', s.assignee.userId, 600, 3600);
    }
    const body = finalizeBody(attemptId);
    expectLimited(await finalize(s.assignee.token, cardId, body), 3600);
    expect(await receiptOf(body.operationId)).toBeUndefined();
    expect(await keysUnder(finalKey(cardId, attemptId))).toEqual([]);
  });

  it('a refusal is logged with its code and no file', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.assignee.userId, cardId);
    await makeEligible(s.reviewer, false);
    const mark = logMark();
    const body = finalizeBody(attemptId);
    expectError(await finalize(s.assignee.token, cardId, body), 'ASSIGNMENT_ON_HOLD', 409);
    const [line] = logged('card.command', mark);
    expect(line).toMatchObject({
      level: WARN,
      command: 'attachment.finalize',
      status: 'REJECTED',
      code: 'ASSIGNMENT_ON_HOLD',
      cardId,
    });
    expect(line).not.toHaveProperty('attachmentId');
  });

  it('a refusal before the transaction is logged too: 404 for an attempt that is not the caller’s', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.assignee.userId, cardId);
    const mark = logMark();
    const body = finalizeBody(attemptId);
    expectError(await finalize(s.reviewer.token, cardId, body), 'NOT_FOUND', 404);
    expect(logged('card.command', mark)).toEqual([
      expect.objectContaining({
        level: WARN,
        command: 'attachment.finalize',
        status: null,
        code: 'NOT_FOUND',
        userId: s.reviewer.userId,
        operationId: body.operationId,
        cardId,
      }),
    ]);
    expect(logged('card.command', mark)[0]).not.toHaveProperty('attachmentId');
  });

  it('the path table row: no board revision, the board shared and the card FOR UPDATE', () => {
    expect(CARD_PATHS['attachment.finalize'].advancesBoardRevision).toBe(false);
    expect(CARD_PATHS['attachment.finalize'].locks.slice(-2)).toEqual([
      { level: 'board', table: 'boards', mode: 'SHARE' },
      { level: 'card', table: 'cards', mode: 'UPDATE' },
    ]);
  });
});

it('no filename and no file content reaches a log line or a receipt', async () => {
  expectNoSecretLogged();
  const refs = await testDb().prisma.$queryRaw<{ ref: string }[]>`
    SELECT COALESCE(result_ref::text, '') AS ref FROM operation_receipts
     WHERE command_type = 'attachment.finalize'`;
  expect(refs.length).toBeGreaterThan(10);
  for (const { ref } of refs) expect(ref).not.toMatch(/file-|Notes /);
});

describe('a duplicate finalization from an uploader who lost read access (System Design §4.3, D-13)', () => {
  it('meets the read rule, not the stored outcome', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.assignee.userId, cardId);
    const body = finalizeBody(attemptId);
    expectApplied(await finalize(s.assignee.token, cardId, body));
    const receipt = await receiptOf(body.operationId);
    const after = await cardState(cardId);
    await fixtureClient().query(
      `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now()
        WHERE id = $1`,
      [s.assignee.workspaceEpisodeId],
    );
    expectError(await finalize(s.assignee.token, cardId, body), 'FORBIDDEN', 403);
    expect(await receiptOf(body.operationId)).toEqual(receipt);
    expect(await cardState(cardId)).toEqual(after);
  });
});
