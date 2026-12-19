// The upload cleanup (FR-22, System Design §5.2) on real PostgreSQL and the Compose MinIO: the
// maintenance tick enqueues CLEAN_UPLOAD_ATTEMPT for every ISSUED or STORED attempt past its
// expiry and the drain margin, and the job expires the attempt, then deletes its temporary object.
// Attempts are made through the upload route; an expiry is moved by writing the row in database
// time, never by a faked clock. A storage failure is injected at the storage adapter, and the
// race with a finalization is held with the barrier and read from PostgreSQL.
import { DeleteObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { AppConfig } from '../../src/common/config/config.module';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import {
  ApiLogger,
  createJsonLogger,
  WORKER_SERVICE,
} from '../../src/common/logging/logger.module';
import { StorageService, StorageUnavailable } from '../../src/common/storage/storage.service';
import type { PrismaClient } from '../../src/generated/prisma/client';
import {
  CLEAN_UPLOAD_CODE,
  createCleanUploadAttemptHandler,
} from '../../src/modules/jobs/clean-upload-attempt.handler';
import type { ClaimedJob } from '../../src/modules/jobs/job-runner';
import {
  MAINTENANCE_TICK_DEFAULTS,
  MaintenanceTick,
} from '../../src/modules/retention/maintenance-tick';
import { waitUntilBlocked } from '../support/barrier';
import { cardContextRef, insertBoard } from '../support/fixtures';
import {
  appGet,
  as,
  expectError,
  fixtureClient,
  lockWaiterPid,
  ownedWorkspace,
  recordSecret,
  setupGovernanceApp,
  testDb,
  uniqueBoardName,
  useBarrier,
  type WorkspaceActor,
  workspaceActorIn,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

const BUCKET = process.env.S3_BUCKET_ATTACHMENTS ?? '';
/** Text of an injected error: it must never reach a log line. */
const ERROR_TEXT = 'fake-error-text-that-must-not-leak';

interface Setup {
  readonly owner: WorkspaceActor;
  readonly assignee: WorkspaceActor;
  readonly cardId: string;
}

async function setup(): Promise<Setup> {
  const { organizationId, workspaceId, owner } = await ownedWorkspace();
  const assignee = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  // The workspace requires review, so a card needs an eligible reviewer.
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
  expect(created.status).toBe(200);
  return { owner, assignee, cardId: (created.body as { data: { cardId: string } }).data.cardId };
}

/** A STORED attempt of the assignee through the upload route. */
async function upload(s: Setup): Promise<string> {
  const response = await as(s.assignee.token)
    .post(`/cards/${s.cardId}/upload-attempts`)
    .query({ filename: recordSecret(`file-${uuidv7()}.txt`) })
    .set('Content-Type', 'application/octet-stream')
    .send(Buffer.from(`${recordSecret(`Notes ${uuidv7()}`)}\n`));
  expect(response.status).toBe(200);
  return (response.body as { data: { uploadAttemptId: string } }).data.uploadAttemptId;
}

const finalize = async (s: Setup, uploadAttemptId: string) =>
  as(s.assignee.token)
    .post(`/cards/${s.cardId}/attachments`)
    .send({
      operationId: uuidv7(),
      expectedVersion: 0,
      contextRef: await cardContextRef(fixtureClient(), s.assignee.userId, s.cardId, {
        version: 0,
      }),
      uploadAttemptId,
    });

/** Moves the attempt's expiry `minutes` into the past (database time). */
const expiredFor = (uploadAttemptId: string, minutes: number) =>
  fixtureClient().query(
    `UPDATE upload_attempts SET expires_at = now() - $2::integer * interval '1 minute'
      WHERE id = $1`,
    [uploadAttemptId, minutes],
  );

const setStatus = (uploadAttemptId: string, status: string) =>
  fixtureClient().query(
    'UPDATE upload_attempts SET status = $2::upload_attempt_status WHERE id = $1',
    [uploadAttemptId, status],
  );

interface AttemptState {
  readonly status: string;
  readonly expiresAt: Date;
}

async function attemptOf(uploadAttemptId: string): Promise<AttemptState | undefined> {
  const [row] = await testDb().prisma.$queryRaw<AttemptState[]>`
    SELECT status::text AS status, expires_at AS "expiresAt"
      FROM upload_attempts WHERE id = ${uploadAttemptId}::uuid`;
  return row;
}

async function keysUnder(prefix: string): Promise<string[]> {
  const listed = await appGet(S3Client).send(
    new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix }),
  );
  return (listed.Contents ?? []).map((item) => item.Key ?? '').sort();
}

const temporaryObjects = (s: Setup) => keysUnder(`uploads/cards/${s.cardId}/`);
const temporaryKey = (s: Setup, id: string) => `uploads/cards/${s.cardId}/${id}`;

interface JobRow {
  readonly type: string;
  readonly status: string;
  readonly payload: unknown;
  readonly maxAttempts: number;
}

async function cleanupJobOf(uploadAttemptId: string): Promise<JobRow[]> {
  return testDb().prisma.$queryRaw<JobRow[]>`
    SELECT type::text AS type, status::text AS status, payload, max_attempts AS "maxAttempts"
      FROM jobs WHERE idempotency_key = ${`CLEAN_UPLOAD_ATTEMPT:${uploadAttemptId}`}`;
}

const job = (uploadAttemptId: string, cardId: string): ClaimedJob => ({
  id: uuidv7(),
  type: 'CLEAN_UPLOAD_ATTEMPT',
  payload: { uploadAttemptId, cardId },
  attempts: 1,
  maxAttempts: 8,
  leaseGeneration: 1n,
});

const handler = (storage: Pick<StorageService, 'delete'> = appGet(StorageService)) =>
  createCleanUploadAttemptHandler({ prisma: testDb().prisma, storage });

/** A tick that runs rounds only when the test calls runRound, and whose log lines the test reads. */
function tick(
  options: { batchSize?: number } = {},
  client: PrismaClient = testDb().prisma,
): { tick: MaintenanceTick; lines: () => Record<string, unknown>[]; text: () => string } {
  const raw: string[] = [];
  const logger = new ApiLogger(
    createJsonLogger({ write: (line) => raw.push(line) }, WORKER_SERVICE),
  );
  const instance = new MaintenanceTick(client, appGet(AppConfig), {
    ...MAINTENANCE_TICK_DEFAULTS,
    logger,
    delay: () => new Promise<void>(() => undefined),
    ...options,
  });
  return {
    tick: instance,
    lines: () => raw.map((line) => JSON.parse(line) as Record<string, unknown>),
    text: () => raw.join(''),
  };
}

describe('the tick enqueues the cleanup after the drain margin', () => {
  it('enqueues one job per ISSUED or STORED attempt past its expiry and the drain margin, with identifiers only', async () => {
    const s = await setup();
    const stored = await upload(s);
    const issued = await upload(s);
    await setStatus(issued, 'ISSUED');
    await expiredFor(stored, 7);
    await expiredFor(issued, 7);
    const { tick: round, lines, text } = tick();

    await round.runRound();

    for (const id of [stored, issued]) {
      expect(await cleanupJobOf(id)).toEqual([
        {
          type: 'CLEAN_UPLOAD_ATTEMPT',
          status: 'PENDING',
          payload: { uploadAttemptId: id, cardId: s.cardId },
          maxAttempts: 8,
        },
      ]);
    }
    const [line, ...more] = lines().filter((l) => l.event === 'upload_attempts.enqueued');
    expect(more).toEqual([]);
    expect(line?.jobs).toEqual(expect.any(Number));
    expect(line?.jobs as number).toBeGreaterThanOrEqual(2);
    // Counts only: no attempt, card or object names the line.
    for (const id of [stored, issued, s.cardId]) expect(text()).not.toContain(id);
  });

  it('a second round creates no second job for an attempt that still waits for its job', async () => {
    const s = await setup();
    const id = await upload(s);
    await expiredFor(id, 7);
    await tick().tick.runRound();
    await tick().tick.runRound();
    expect(await cleanupJobOf(id)).toHaveLength(1);
  });

  it('leaves an attempt inside the drain margin, and a FINALIZED, REJECTED or EXPIRED one, without a job', async () => {
    const s = await setup();
    const inside = await upload(s);
    await expiredFor(inside, 5);
    const others = await Promise.all(['FINALIZED', 'REJECTED', 'EXPIRED'].map(() => upload(s)));
    for (const [index, status] of ['FINALIZED', 'REJECTED', 'EXPIRED'].entries()) {
      const id = others[index] ?? '';
      await setStatus(id, status);
      await expiredFor(id, 60);
    }

    await tick().tick.runRound();

    for (const id of [inside, ...others]) expect(await cleanupJobOf(id)).toEqual([]);
  });

  it('logs the jobs it created: two for two newly drained attempts, then none', async () => {
    // A first round gives every attempt other specs left drained its job, so only these count.
    await tick().tick.runRound();
    const s = await setup();
    const ids = [await upload(s), await upload(s)];
    for (const id of ids) await expiredFor(id, 7);
    const first = tick();
    const second = tick();

    await first.tick.runRound();
    await second.tick.runRound();

    const enqueued = (lines: Record<string, unknown>[]) =>
      lines.filter((line) => line.event === 'upload_attempts.enqueued').map((line) => line.jobs);
    expect(enqueued(first.lines())).toEqual([2]);
    expect(enqueued(second.lines())).toEqual([0]);
  });

  it('enqueues across batches when more attempts are due than one batch holds', async () => {
    const s = await setup();
    const ids = [await upload(s), await upload(s), await upload(s)];
    for (const id of ids) await expiredFor(id, 7);

    await tick({ batchSize: 2 }).tick.runRound();

    for (const id of ids) expect(await cleanupJobOf(id)).toHaveLength(1);
  });

  it('keeps the jobs it enqueued when the holder transaction fails afterwards: they run in their own transactions', async () => {
    const s = await setup();
    const id = await upload(s);
    await expiredFor(id, 7);
    // The holder is the only transaction given a time limit; it rolls back after its work.
    const prisma = testDb().prisma;
    const holderRollsBack = new Proxy(prisma, {
      get(target, key) {
        if (key === '$transaction') {
          return (work: (tx: unknown) => Promise<unknown>, options?: { timeout?: number }) =>
            target.$transaction(async (tx) => {
              const result = await work(tx);
              if (options?.timeout !== undefined) throw new Error(ERROR_TEXT);
              return result;
            }, options);
        }
        const value: unknown = Reflect.get(target, key);
        return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
      },
    });
    const { tick: round, text } = tick({}, holderRollsBack);

    await expect(round.runRound()).resolves.toBe('failed');

    expect(await cleanupJobOf(id)).toHaveLength(1);
    expect(text()).not.toContain(ERROR_TEXT);
  });
});

describe('the cleanup job', () => {
  it.each(['ISSUED', 'STORED'])(
    'expires a drained %s attempt and deletes its temporary object; a rerun changes nothing',
    async (status) => {
      const s = await setup();
      const id = await upload(s);
      await setStatus(id, status);
      await expiredFor(id, 7);
      expect(await temporaryObjects(s)).toEqual([temporaryKey(s, id)]);

      expect(await handler()(job(id, s.cardId))).toEqual({ outcome: 'succeeded' });

      const after = await attemptOf(id);
      expect(after?.status).toBe('EXPIRED');
      expect(await temporaryObjects(s)).toEqual([]);
      expect(await handler()(job(id, s.cardId))).toEqual({ outcome: 'succeeded' });
      expect(await attemptOf(id)).toEqual(after);
    },
  );

  it('counts a temporary object that is already gone as deleted', async () => {
    const s = await setup();
    const id = await upload(s);
    await expiredFor(id, 7);
    await appGet(S3Client).send(
      new DeleteObjectCommand({ Bucket: BUCKET, Key: temporaryKey(s, id) }),
    );

    expect(await handler()(job(id, s.cardId))).toEqual({ outcome: 'succeeded' });
    expect((await attemptOf(id))?.status).toBe('EXPIRED');
  });

  it('takes the drain margin as 360 s: an attempt 350 s past its expiry waits, one 370 s past it is cleaned', async () => {
    const s = await setup();
    const [inside, past] = [await upload(s), await upload(s)];
    const secondsAgo = (id: string, seconds: number) =>
      fixtureClient().query(
        `UPDATE upload_attempts SET expires_at = now() - $2::integer * interval '1 second'
          WHERE id = $1`,
        [id, seconds],
      );
    await secondsAgo(inside, 350);
    await secondsAgo(past, 370);

    await tick().tick.runRound();

    expect(await cleanupJobOf(inside)).toEqual([]);
    expect(await cleanupJobOf(past)).toHaveLength(1);
    expect(await handler()(job(inside, s.cardId))).toEqual({
      outcome: 'retry',
      code: CLEAN_UPLOAD_CODE.NOT_DRAINED,
    });
    expect(await handler()(job(past, s.cardId))).toEqual({ outcome: 'succeeded' });
    expect((await attemptOf(inside))?.status).toBe('STORED');
    expect((await attemptOf(past))?.status).toBe('EXPIRED');
  });

  it('keeps the row of a REJECTED attempt', async () => {
    const s = await setup();
    const id = await upload(s);
    await setStatus(id, 'REJECTED');
    await expiredFor(id, 7);
    const before = await attemptOf(id);

    expect(await handler()(job(id, s.cardId))).toEqual({ outcome: 'succeeded' });

    expect(await attemptOf(id)).toEqual(before);
  });

  it('does not touch an attempt inside the drain margin: retry, row and object kept', async () => {
    const s = await setup();
    const id = await upload(s);
    await expiredFor(id, 5);
    const before = await attemptOf(id);

    expect(await handler()(job(id, s.cardId))).toEqual({
      outcome: 'retry',
      code: CLEAN_UPLOAD_CODE.NOT_DRAINED,
    });
    expect(await attemptOf(id)).toEqual(before);
    expect(await temporaryObjects(s)).toEqual([temporaryKey(s, id)]);
  });

  it('deletes the temporary object a finalization left behind and keeps the FINALIZED row', async () => {
    const s = await setup();
    const id = await upload(s);
    // Fault injection at the adapter: the finalization's best-effort delete fails once.
    const failedDelete = jest
      .spyOn(appGet(StorageService), 'delete')
      .mockRejectedValueOnce(new StorageUnavailable('FAILED'));
    expect((await finalize(s, id)).status).toBe(200);
    expect(failedDelete).toHaveBeenCalledTimes(1);
    failedDelete.mockRestore();
    expect(await temporaryObjects(s)).toEqual([temporaryKey(s, id)]);
    const before = await attemptOf(id);
    expect(before?.status).toBe('FINALIZED');

    expect(await handler()(job(id, s.cardId))).toEqual({ outcome: 'succeeded' });

    expect(await temporaryObjects(s)).toEqual([]);
    expect(await attemptOf(id)).toEqual(before);
    expect(await keysUnder(`attachments/cards/${s.cardId}/${id}`)).toEqual([
      `attachments/cards/${s.cardId}/${id}`,
    ]);
  });

  it('on a storage failure answers retry with the row already EXPIRED and the object kept; the next run deletes it', async () => {
    const s = await setup();
    const id = await upload(s);
    await expiredFor(id, 7);
    const failing = { delete: () => Promise.reject(new StorageUnavailable('FAILED')) };

    expect(await handler(failing)(job(id, s.cardId))).toEqual({
      outcome: 'retry',
      code: CLEAN_UPLOAD_CODE.STORAGE_UNAVAILABLE,
    });
    expect((await attemptOf(id))?.status).toBe('EXPIRED');
    expect(await temporaryObjects(s)).toEqual([temporaryKey(s, id)]);

    expect(await handler()(job(id, s.cardId))).toEqual({ outcome: 'succeeded' });
    expect(await temporaryObjects(s)).toEqual([]);
  });

  it('succeeds for an attempt that no longer exists', async () => {
    expect(await handler()(job(uuidv7(), uuidv7()))).toEqual({ outcome: 'succeeded' });
  });

  it.each([
    ['no card', { uploadAttemptId: uuidv7() }],
    ['an extra key', { uploadAttemptId: uuidv7(), cardId: uuidv7(), name: uuidv7() }],
    ['a value that is not a UUID', { uploadAttemptId: 'x', cardId: uuidv7() }],
  ])('ends a job with %s in its payload as dead', async (_case, payload) => {
    expect(await handler()({ ...job(uuidv7(), uuidv7()), payload })).toEqual({
      outcome: 'dead',
      code: CLEAN_UPLOAD_CODE.PAYLOAD_INVALID,
    });
  });
});

describe('finalization against the cleanup: the attempt row decides', () => {
  it('waits on the attempt row a finalization holds, then finds it FINALIZED and keeps the row', async () => {
    const s = await setup();
    const id = await upload(s);
    const barrier = useBarrier();
    const held = barrier.checkpoint('finalization before COMMIT', 'beforeCommit', {
      label: 'attachment.finalize',
    });
    const finalizing = finalize(s, id);
    await held.reached;

    const cleaning = handler()(job(id, s.cardId));
    const waiter = await lockWaiterPid();
    const wait = await waitUntilBlocked(testDb().prisma, waiter);
    expect(wait.waitEventType).toBe('Lock');
    const [query] = await testDb().prisma.$queryRaw<{ query: string }[]>`
      SELECT query FROM pg_stat_activity WHERE pid = ${waiter}`;
    expect(query?.query).toMatch(/FROM "upload_attempts"[\s\S]*FOR UPDATE/);
    held.release();

    expect((await finalizing).status).toBe(200);
    expect(await cleaning).toEqual({ outcome: 'succeeded' });
    expect((await attemptOf(id))?.status).toBe('FINALIZED');
    const [file] = await testDb().prisma.$queryRaw<{ state: string }[]>`
      SELECT state::text AS state FROM attachments WHERE id = ${id}::uuid`;
    expect(file?.state).toBe('ACTIVE');
    expect(await keysUnder(`attachments/cards/${s.cardId}/${id}`)).toHaveLength(1);
  });

  it('a finalization after the cleanup answers its existing refusal and adds no file', async () => {
    const s = await setup();
    const id = await upload(s);
    await expiredFor(id, 7);
    expect(await handler()(job(id, s.cardId))).toEqual({ outcome: 'succeeded' });

    expectError(await finalize(s, id), 'UPLOAD_ATTEMPT_UNUSABLE', 409);

    expect((await attemptOf(id))?.status).toBe('EXPIRED');
    const files = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM attachments WHERE id = ${id}::uuid`;
    expect(files).toEqual([]);
  });
});
