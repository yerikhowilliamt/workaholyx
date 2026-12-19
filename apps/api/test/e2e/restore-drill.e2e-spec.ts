// The restore drill (System Design §5.3, §5.4.4, V-08, V-09, V-16, PRD AC-51): a real backup and a
// real restore. State is built in this worker's harness database, dumped with pg_dump in the
// Compose PostgreSQL as the backup script does, and changed afterwards through the API and the
// purge handler, with the journal entries going to the spec's own bucket; the dump is restored
// with pg_restore into a second harness database, the built tool runs against it, and the built
// API, started on that database, answers as a person would see it. The second database follows
// the harness naming, so the run's teardown drops it.
import request from 'supertest';
import { Client } from 'pg';
import { CONFIGURED_VALUES } from '../../src/common/config/configured-values';
import { OperationsStorage, StorageService } from '../../src/common/storage/storage.service';
import { createPurgeCardHandler } from '../../src/modules/jobs/purge-card.handler';
import { databaseUrl } from '../integration/global-setup';
import { testDatabaseName, workerKey } from '../integration/database';
import {
  type ApiProcess,
  BUILD_AND_START_TIMEOUT_MS,
  buildApi,
  startApiProcess,
} from '../support/api-process';
import { claimPurgeJob, deletionScene, purgeReadyCard } from '../support/deletion-scene';
import { setChangeWindow } from '../support/fixtures';
import {
  actorIn,
  api,
  appGet,
  as,
  cookie,
  expectInvitation,
  fakeEmail,
  fixtureClient,
  latestToken,
  NEW_PASSWORD,
  PASSWORD,
  sessionTokenOf,
  setupGovernanceApp,
  testDb,
  tokenOfInvitation,
  verifiedAccount,
} from '../support/governance-app';
import {
  databaseNow,
  dumpDatabase,
  restoreDatabase,
  runBuiltTool,
  setupRestoreTool,
  toolGet,
} from '../support/restore';

jest.setTimeout(BUILD_AND_START_TIMEOUT_MS);

setupGovernanceApp();
setupRestoreTool();

const HOUR_MS = 3_600_000;
const restored = testDatabaseName(`restore_${workerKey()}`);

let server: ApiProcess | undefined;
let database: Client | undefined;

beforeAll(() => buildApi(), BUILD_AND_START_TIMEOUT_MS);

afterAll(async () => {
  await database?.end();
  if (server !== undefined) expect(await server.stop()).toBe(0);
});

/** One value of the restored database. */
async function inRestored<T>(sql: string, values: unknown[]): Promise<T | undefined> {
  const result = await database?.query(sql, values);
  return result?.rows[0] as T | undefined;
}

it('restores a backup without reviving access, a deleted card or a short window', async () => {
  // Before the backup.
  const scene = await deletionScene();
  const removed = await actorIn(scene.organizationId, 'member');
  const changing = await verifiedAccount();
  const resetting = await verifiedAccount();
  const invitee = await verifiedAccount();
  const purged = await purgeReadyCard(scene);
  const [anchored] = await testDb().prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM card_changes WHERE card_id = ${purged.otherCardId}::uuid AND sequence = 1`;
  const changeId = anchored?.id ?? '';
  // A provisional deadline the snapshot rule must extend: an hour short of seven days from now.
  await setChangeWindow(fixtureClient(), changeId, {
    disputeClosesAt: new Date((await databaseNow()).getTime() + 167 * HOUR_MS),
  });
  expect((await api().post('/auth/password-reset').send({ email: resetting.email })).status).toBe(
    202,
  );
  const resetToken = await latestToken(resetting.userId, 'PASSWORD_RESET');
  const invite = async (email: string) =>
    expectInvitation(
      await as(scene.organizationOwner.token)
        .post(`/organizations/${scene.organizationId}/invitations`)
        .send({ email, role: 'MEMBER' }),
      201,
    ).id;
  const invitedBefore = await invite(invitee.email);
  const tokenBefore = await tokenOfInvitation(invitedBefore);

  const dump = await dumpDatabase(testDb().name);
  // Every commit the dump holds is before this time: the second time of the backup's key.
  const snapshot = await databaseNow();

  // After the backup: a removal, a password change and a new invitation through the API, with
  // their journal entries in the spec's bucket, and the card's purge by the real handler.
  const application = appGet(OperationsStorage);
  const put = application.put.bind(application);
  jest
    .spyOn(application, 'put')
    .mockImplementation((key, ...rest) =>
      key.startsWith('security-journal/')
        ? toolGet(OperationsStorage).put(key, ...rest)
        : put(key, ...rest),
    );
  for (const response of [
    await as(scene.organizationOwner.token).post(
      `/organizations/${scene.organizationId}/members/${String(removed.episodeId)}/remove`,
    ),
    await api()
      .put('/me/password')
      .set('Cookie', cookie(changing.token))
      .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD }),
  ]) {
    expect(response.status).toBeLessThan(300);
  }
  jest.restoreAllMocks();
  const invitedAfter = await invite(fakeEmail());
  const purge = createPurgeCardHandler({
    prisma: testDb().prisma,
    storage: appGet(StorageService),
    operations: toolGet(OperationsStorage),
    journal: CONFIGURED_VALUES.deletionJournal,
  });
  expect(await purge(await claimPurgeJob(purged.cardId))).toEqual({ outcome: 'succeeded' });

  // The restore.
  await restoreDatabase(restored, dump);
  database = new Client({ connectionString: databaseUrl(restored) });
  await database.connect();
  // After pg_restore, a row's commit time is the restore's own, never null and never the change's,
  // so only the snapshot rule can verify the anchor (System Design §4.8.1).
  const commit = await inRestored<{ at: Date | null }>(
    'SELECT pg_xact_commit_timestamp(xmin) AS at FROM card_changes WHERE id = $1',
    [changeId],
  );
  expect(commit?.at).toBeInstanceOf(Date);
  expect((commit?.at ?? new Date(0)).getTime()).toBeGreaterThan(snapshot.getTime());
  // The bucket as it stands: the purge removed the card's objects, while the restored rows still
  // hold its files, so only a step 4 that runs before the attachment verification lets the tool
  // reach exit 0: an ACTIVE file without its object stops step 5. Every other file the rows name
  // has its object.
  const purgedFiles = await database.query(
    `SELECT id FROM attachments WHERE card_id = $1 AND state = 'ACTIVE'`,
    [purged.cardId],
  );
  expect(purgedFiles.rowCount).toBeGreaterThan(0);
  const files = await database.query<{ key: string }>(
    `SELECT object_key AS key FROM attachments
      WHERE state IN ('ACTIVE', 'REMOVED') AND card_id <> $1`,
    [purged.cardId],
  );
  for (const { key } of files.rows) {
    await toolGet(StorageService).put(key, Buffer.from('file\n'), 'text/plain');
  }
  expect(await toolGet(StorageService).list(`attachments/cards/${purged.cardId}/`)).toEqual([]);
  expect(
    await inRestored('SELECT 1 AS one FROM cards WHERE id = $1', [purged.cardId]),
  ).toBeDefined();

  const time = ['--snapshot-finished-at', snapshot.toISOString()];
  const unlistable = await runBuiltTool(time, {
    DATABASE_URL: databaseUrl(restored),
    S3_BUCKET_OPERATIONS: 'workaholyx-test-missing-journal',
  });
  expect(unlistable.code).toBe(2);
  const run = await runBuiltTool(time, { DATABASE_URL: databaseUrl(restored) });
  expect(run.code).toBe(0);
  expect(run.events).toContain('restore.finished');

  // What the restored rows hold.
  expect(
    await inRestored(
      'SELECT status::text AS status, end_reason::text AS reason FROM organization_memberships WHERE id = $1',
      [removed.episodeId],
    ),
  ).toEqual({ status: 'ENDED', reason: 'REMOVED' });
  expect(await inRestored('SELECT 1 AS one FROM cards WHERE id = $1', [purged.cardId])).toBe(
    undefined,
  );
  expect(
    await inRestored(
      'SELECT deleted_by_user_id AS "deletedBy" FROM card_deletion_records WHERE card_id = $1',
      [purged.cardId],
    ),
  ).toEqual({ deletedBy: purged.requesterUserId });
  expect(
    await inRestored(
      'SELECT dispute_closes_at AS "closesAt", anchor_verified AS verified FROM card_changes WHERE id = $1',
      [changeId],
    ),
  ).toEqual({ closesAt: new Date(snapshot.getTime() + 168 * HOUR_MS), verified: true });
  expect(await toolGet(StorageService).list(`attachments/cards/${purged.cardId}/`)).toEqual([]);

  // What a person sees through the API on the restored database.
  server = await startApiProcess(databaseUrl(restored));
  const http = () => request(server?.url ?? '');
  expect((await http().get('/me').set('Cookie', cookie(removed.token))).status).toBe(401);
  const login = (email: string, password = PASSWORD) =>
    http().post('/auth/login').send({ email, password });
  const changed = await login(changing.email);
  expect({ status: changed.status, code: (changed.body as { code: string }).code }).toEqual({
    status: 403,
    code: 'PASSWORD_RESET_REQUIRED',
  });
  const confirm = await http()
    .post('/auth/password-reset/confirm')
    .send({ token: resetToken, newPassword: NEW_PASSWORD });
  expect({ status: confirm.status, code: (confirm.body as { code: string }).code }).toEqual({
    status: 400,
    code: 'TOKEN_INVALID',
  });
  const signedIn = await login(invitee.email);
  expect(signedIn.status).toBe(200);
  const session = cookie(sessionTokenOf(signedIn));
  const accepted = await http()
    .post('/invitations/accept')
    .set('Cookie', session)
    .send({ token: tokenBefore });
  expect({ status: accepted.status, code: (accepted.body as { code: string }).code }).toEqual({
    status: 400,
    code: 'TOKEN_INVALID',
  });
  expect(
    await inRestored('SELECT status::text AS status FROM invitations WHERE id = $1', [
      invitedBefore,
    ]),
  ).toEqual({ status: 'INVALIDATED' });
  // Made after the backup: the restored database never held it.
  expect(await inRestored('SELECT 1 AS one FROM invitations WHERE id = $1', [invitedAfter])).toBe(
    undefined,
  );
  const owner = await login(scene.owner.email);
  expect(owner.status).toBe(200);
  const ownerSession = cookie(sessionTokenOf(owner));
  expect((await http().get(`/cards/${purged.cardId}`).set('Cookie', ownerSession)).status).toBe(
    404,
  );
});
