// The restore tool's security steps (System Design §5.3, §5.4.4), on this worker's harness
// database and the Compose MinIO, with a journal bucket of the spec's own (support/restore.ts). The
// restored database is the rows as the test leaves them; the snapshot's finish time is set from the
// database clock and each entry's time relative to it, so the replay window (the snapshot minus
// one hour) is exact to the minute. Every rule is read back from committed rows, and through the
// API where a person would notice it: an old session, a reset link, a password sign-in.
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { OperationsStorage, StorageUnavailable } from '../../src/common/storage/storage.service';
import { EXIT, parseSnapshotTime } from '../../src/modules/restore/restore-steps';
import { insertBoard, insertCard, insertDisputeCase, insertJob } from '../support/fixtures';
import {
  account,
  actorIn,
  api,
  appGet,
  as,
  cookie,
  credentialOf,
  episodesOf,
  expectError,
  expectInvitation,
  expectNoSecretLogged,
  expectUser,
  fakeEmail,
  fixtureClient,
  googleOnlyUser,
  latestToken,
  liveSessions,
  logged,
  logMark,
  newSession,
  NEW_PASSWORD,
  ownedOrganization,
  setupGovernanceApp,
  signIn,
  testDb,
  workspaceActorIn,
  workspaceEpisodesOf,
  workspaceIn,
} from '../support/governance-app';
import {
  databaseNow,
  minutesFrom,
  putEntry,
  putText,
  removeEntry,
  restoreSnapshot,
  runRestore,
  setupRestoreTool,
  type TestEntry,
  toolGet,
} from '../support/restore';

jest.setTimeout(60_000);

setupGovernanceApp();
setupRestoreTool();

/** A snapshot that finished ten minutes ago, so an entry up to ten minutes after it is in the past. */
const snapshotTime = async (): Promise<Date> => minutesFrom(await databaseNow(), -10);

interface OrganizationEpisode {
  readonly status: string;
  readonly endReason: string | null;
  readonly deactivatedAt: Date | null;
  readonly endedAt: Date | null;
}

async function organizationEpisode(id: string | null): Promise<OrganizationEpisode> {
  const [row] = await testDb().prisma.$queryRaw<OrganizationEpisode[]>`
    SELECT status::text AS status, end_reason::text AS "endReason",
           deactivated_at AS "deactivatedAt", ended_at AS "endedAt"
      FROM organization_memberships WHERE id = ${id}::uuid`;
  if (row === undefined) throw new Error('No such organization episode.');
  return row;
}

interface WorkspaceEpisode extends OrganizationEpisode {
  readonly reviewerEligible: boolean;
}

async function workspaceEpisode(id: string | null): Promise<WorkspaceEpisode> {
  const [row] = await testDb().prisma.$queryRaw<WorkspaceEpisode[]>`
    SELECT status::text AS status, end_reason::text AS "endReason",
           deactivated_at AS "deactivatedAt", ended_at AS "endedAt",
           reviewer_eligible AS "reviewerEligible"
      FROM workspace_memberships WHERE id = ${id}::uuid`;
  if (row === undefined) throw new Error('No such workspace episode.');
  return row;
}

const ACTIVE = { status: 'ACTIVE', endReason: null, endedAt: null };

/** The fields of the last line of `event` written since `from`, without the logger's own. */
function lastLine(event: string, from: number): Record<string, unknown> {
  const line = logged(event, from).at(-1);
  if (line === undefined) throw new Error(`No ${event} line.`);
  return fieldsOf(line);
}

/** A log line without the fields every line carries. */
const fieldsOf = (line: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(line).filter(
      ([field]) => !['level', 'time', 'pid', 'service', 'msg', 'event'].includes(field),
    ),
  );

/** An organization created through the API, its owner's episode, and an ACTIVE workspace. */
async function organizationScene() {
  const { owner, organization } = await ownedOrganization();
  const [ownerEpisode] = await episodesOf(organization.id, owner.userId);
  const workspaceId = await workspaceIn(organization.id, owner.userId);
  const workspaceOwner = await workspaceActorIn(workspaceId, organization.id, 'workspace owner');
  return {
    owner,
    ownerEpisodeId: ownerEpisode?.id ?? null,
    organizationId: organization.id,
    workspaceId,
    workspaceOwner,
  };
}

/** Entries stored for one test; `cleanUp` removes them, so a later run does not read them. */
function entries() {
  const keys: string[] = [];
  return {
    put: async (entry: TestEntry) => {
      keys.push(await putEntry(entry));
    },
    cleanUp: () => Promise.all(keys.map(removeEntry)),
  };
}

describe('step 0: both journals must be readable', () => {
  it.each(['security-journal/', 'deletion-journal/'])(
    'exits 2 and changes nothing when %s cannot be listed',
    async (failing) => {
      const { organizationId, workspaceOwner } = await organizationScene();
      await account();
      const stored = entries();
      await stored.put({
        type: 'MEMBERSHIP_ENDED',
        occurredAt: await databaseNow(),
        userId: workspaceOwner.userId,
        organizationId,
        membershipId: String(workspaceOwner.episodeId),
      });
      const storage = toolGet(OperationsStorage);
      const list = storage.list.bind(storage);
      jest
        .spyOn(storage, 'list')
        .mockImplementation((prefix, ...rest) =>
          prefix === failing
            ? Promise.reject(new StorageUnavailable('FAILED'))
            : list(prefix, ...rest),
        );
      const before = await restoreSnapshot();
      const from = logMark();

      expect(await runRestore(await databaseNow())).toBe(EXIT.JOURNAL_UNREADABLE);

      expect(await restoreSnapshot()).toEqual(before);
      expect(lastLine('restore.stopped', from)).toEqual({
        code: 'JOURNAL_UNREADABLE',
        reason: 'LIST_FAILED',
      });
      await stored.cleanUp();
    },
  );

  type Valid = Record<string, string | null>;
  it.each([
    ['not JSON', 'INVALID_ENTRY', () => 'not a journal entry'],
    [
      'an unknown type',
      'INVALID_ENTRY',
      (valid: Valid) => ({ ...valid, type: 'MEMBERSHIP_GRANTED' }),
    ],
    [
      'a removal without its episode',
      'INVALID_ENTRY',
      (valid: Valid) => ({ ...valid, membershipId: undefined }),
    ],
    [
      'a reviewer revocation without its workspace',
      'INVALID_ENTRY',
      (valid: Valid) => ({ ...valid, type: 'REVIEWER_REVOKED' }),
    ],
    [
      'a time that is not ISO 8601',
      'INVALID_ENTRY',
      (valid: Valid) => ({ ...valid, occurredAt: 'yesterday' }),
    ],
    ['a read that fails', 'READ_FAILED', (valid: Valid) => valid],
  ])('exits 2 and changes nothing on an entry of the window with %s', async (_, reason, body) => {
    await account();
    const now = await databaseNow();
    const key = `security-journal/${now.toISOString().slice(0, 10)}/${uuidv7()}`;
    const { organizationId, workspaceOwner } = await organizationScene();
    const valid: Valid = {
      type: 'MEMBERSHIP_ENDED',
      occurredAt: now.toISOString(),
      userId: workspaceOwner.userId,
      organizationId,
      membershipId: workspaceOwner.episodeId,
    };
    const text = body(valid);
    await putText(key, typeof text === 'string' ? text : JSON.stringify(text));
    if (reason === 'READ_FAILED') {
      const storage = toolGet(OperationsStorage);
      const get = storage.get.bind(storage);
      jest
        .spyOn(storage, 'get')
        .mockImplementation((asked, ...rest) =>
          asked === key ? Promise.reject(new StorageUnavailable('FAILED')) : get(asked, ...rest),
        );
    }
    const before = await restoreSnapshot();
    const from = logMark();

    expect(await runRestore(now)).toBe(EXIT.JOURNAL_UNREADABLE);

    expect(await restoreSnapshot()).toEqual(before);
    expect(lastLine('restore.stopped', from)).toEqual({ code: 'JOURNAL_UNREADABLE', reason });
    await removeEntry(key);
  });
});

describe('step 1: unconditional invalidation', () => {
  it('revokes every session, invalidates every pending invitation, expires every unused token and ends every email job that could still send', async () => {
    const { owner, organizationId } = await organizationScene();
    const person = await account();
    expect((await api().post('/auth/password-reset').send({ email: person.email })).status).toBe(
      202,
    );
    const resetToken = await latestToken(person.userId, 'PASSWORD_RESET');
    const verificationToken = await latestToken(person.userId, 'EMAIL_VERIFICATION');
    const invitation = expectInvitation(
      await as(owner.token)
        .post(`/organizations/${organizationId}/invitations`)
        .send({ email: fakeEmail(), role: 'MEMBER' }),
      201,
    );
    const lease = { leaseOwner: 'worker-restore-test', leaseGeneration: 1, attempts: 1 };
    const retryable = await insertJob(fixtureClient(), {
      status: 'FAILED_RETRYABLE',
      attempts: 1,
      lastError: 'SMTP_UNAVAILABLE',
    });
    const running = await insertJob(fixtureClient(), {
      ...lease,
      status: 'RUNNING',
      leaseExpiresAt: minutesFrom(await databaseNow(), 1),
    });
    const otherType = await insertJob(fixtureClient(), {
      type: 'CHECK_DELETION_JOURNAL',
      status: 'PENDING',
    });
    const otherDone = await insertJob(fixtureClient(), {
      status: 'SUCCEEDED',
      completedAt: new Date(),
    });
    const [pendingEmail] = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM jobs WHERE type = 'SEND_EMAIL' AND status = 'PENDING'
         AND payload ->> 'invitationId' = ${invitation.id}`;
    const jobsBefore = await jobs([otherType, otherDone]);

    expect(await runRestore(await databaseNow())).toBe(EXIT.DONE);

    expect(await liveSessions(person.userId)).toBe(0);
    expect(await liveSessions(owner.userId)).toBe(0);
    expectError(await api().get('/me').set('Cookie', cookie(person.token)), 'UNAUTHENTICATED', 401);
    const [stored] = await testDb().prisma.$queryRaw<{ status: string; closed: boolean }[]>`
      SELECT status::text AS status, closed_at IS NOT NULL AS closed
        FROM invitations WHERE id = ${invitation.id}::uuid`;
    expect(stored).toEqual({ status: 'INVALIDATED', closed: true });
    // Both links answer as an expired token does (the same 400 as an unknown one).
    expectError(
      await api()
        .post('/auth/password-reset/confirm')
        .send({ token: resetToken, newPassword: NEW_PASSWORD }),
      'TOKEN_INVALID',
      400,
    );
    expectError(
      await api().post('/auth/email-verification/confirm').send({ token: verificationToken }),
      'TOKEN_INVALID',
      400,
    );
    const ended = [pendingEmail?.id ?? '', retryable, running];
    expect(await jobs(ended)).toEqual(
      ended.map((id) => ({
        id,
        status: 'DEAD',
        lastError: 'RESTORE_CANCELLED',
        completed: true,
        leased: false,
      })),
    );
    expect(await jobs([otherType, otherDone])).toEqual(jobsBefore);
    // Signing in again works; the new session is live.
    await newSession(person.email);
    expect(await liveSessions(person.userId)).toBe(1);
  });
});

async function jobs(ids: readonly string[]) {
  return testDb().prisma.$queryRaw<
    { id: string; status: string; lastError: string | null; completed: boolean; leased: boolean }[]
  >`
    SELECT id, status::text AS status, last_error AS "lastError",
           completed_at IS NOT NULL AS completed, lease_expires_at IS NOT NULL AS leased
      FROM jobs WHERE id = ANY(${ids}::uuid[]) ORDER BY array_position(${ids}::uuid[], id)`;
}

describe('step 2: revocations replayed from the window on', () => {
  it('applies the removals, deactivations and reviewer revocations from the snapshot minus one hour, and no other type', async () => {
    const scene = await organizationScene();
    const { organizationId, workspaceId } = scene;
    const inWindow = await actorIn(organizationId, 'member');
    const beforeWindow = await actorIn(organizationId, 'member');
    const afterSnapshot = await actorIn(organizationId, 'member');
    const reviewer = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
    await testDb().prisma.$executeRaw`
      UPDATE workspace_memberships SET reviewer_eligible = true
       WHERE id = ${reviewer.workspaceEpisodeId}::uuid`;
    const suspended = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
    const snapshot = await snapshotTime();
    const at = (minutes: number) => minutesFrom(snapshot, minutes);
    const stored = entries();
    const membership = (actor: { userId: string; episodeId: string | null }) => ({
      userId: actor.userId,
      organizationId,
      membershipId: String(actor.episodeId),
    });
    await stored.put({ type: 'MEMBERSHIP_ENDED', occurredAt: at(-59), ...membership(inWindow) });
    await stored.put({
      type: 'MEMBERSHIP_ENDED',
      occurredAt: at(-61),
      ...membership(beforeWindow),
    });
    await stored.put({
      type: 'MEMBERSHIP_DEACTIVATED',
      occurredAt: at(5),
      ...membership(afterSnapshot),
    });
    await stored.put({
      type: 'REVIEWER_REVOKED',
      occurredAt: at(-30),
      userId: reviewer.userId,
      organizationId,
      workspaceId,
      membershipId: String(reviewer.workspaceEpisodeId),
    });
    await stored.put({
      type: 'MEMBERSHIP_DEACTIVATED',
      occurredAt: at(-30),
      userId: suspended.userId,
      organizationId,
      workspaceId,
      membershipId: String(suspended.workspaceEpisodeId),
    });
    // Types that are not a membership revocation change no membership, even carrying an episode.
    for (const type of ['GOOGLE_LINKED', 'SESSION_REVOKED', 'PASSWORD_CHANGED']) {
      await stored.put({ type, occurredAt: at(-30), ...membership(beforeWindow) });
    }
    const from = logMark();

    expect(await runRestore(snapshot)).toBe(EXIT.DONE);

    expect(await organizationEpisode(inWindow.episodeId)).toEqual({
      status: 'ENDED',
      endReason: 'REMOVED',
      deactivatedAt: null,
      endedAt: at(-59),
    });
    expect(await organizationEpisode(beforeWindow.episodeId)).toMatchObject(ACTIVE);
    expect(await organizationEpisode(afterSnapshot.episodeId)).toMatchObject({
      status: 'DEACTIVATED',
      deactivatedAt: at(5),
    });
    expect(await workspaceEpisode(reviewer.workspaceEpisodeId)).toMatchObject({
      ...ACTIVE,
      reviewerEligible: false,
    });
    expect(await workspaceEpisode(suspended.workspaceEpisodeId)).toMatchObject({
      status: 'DEACTIVATED',
      deactivatedAt: at(-30),
    });
    expect(await organizationEpisode(scene.ownerEpisodeId)).toMatchObject(ACTIVE);
    expect(await workspaceEpisode(scene.workspaceOwner.workspaceEpisodeId)).toMatchObject(ACTIVE);
    // Exact: entries of earlier tests in the window changed nothing more, and no other bucket is read.
    expect(lastLine('restore.replayed', from)).toEqual({
      ended: 1,
      deactivated: 2,
      reviewerRevoked: 1,
      passwordResets: 1,
    });
    await stored.cleanUp();
  });

  it('ends the workspace episodes of a removed organization member, whatever the entries say or their order, and releases the cases they handle', async () => {
    const { owner, organizationId, workspaceId, workspaceOwner } = await organizationScene();
    const handler = await workspaceActorIn(workspaceId, organizationId, 'workspace owner');
    const member = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
    const boardId = await insertBoard(fixtureClient(), {
      workspaceId,
      createdByUserId: owner.userId,
    });
    const { cardId } = await insertCard(fixtureClient(), {
      boardId,
      createdByUserId: owner.userId,
      assigneeUserId: member.userId,
    });
    const { caseId } = await insertDisputeCase(fixtureClient(), {
      cardId,
      handlerUserId: handler.userId,
    });
    const snapshot = await snapshotTime();
    const stored = entries();
    // The handler's cascade entry is older than the organization entry; the member's was never
    // written (the journal is written after COMMIT, with no retry).
    await stored.put({
      type: 'MEMBERSHIP_ENDED',
      occurredAt: minutesFrom(snapshot, -25),
      userId: handler.userId,
      organizationId,
      workspaceId,
      membershipId: String(handler.workspaceEpisodeId),
    });
    for (const actor of [handler, member]) {
      await stored.put({
        type: 'MEMBERSHIP_ENDED',
        occurredAt: minutesFrom(snapshot, -20),
        userId: actor.userId,
        organizationId,
        membershipId: String(actor.episodeId),
      });
    }
    const from = logMark();

    expect(await runRestore(snapshot)).toBe(EXIT.DONE);

    for (const actor of [handler, member]) {
      expect(await organizationEpisode(actor.episodeId)).toMatchObject({
        status: 'ENDED',
        endReason: 'REMOVED',
      });
      expect(await workspaceEpisode(actor.workspaceEpisodeId)).toMatchObject({
        status: 'ENDED',
        endReason: 'ORGANIZATION_ENDED',
        endedAt: minutesFrom(snapshot, -20),
      });
    }
    expect(await workspaceEpisode(workspaceOwner.workspaceEpisodeId)).toMatchObject(ACTIVE);
    const [disputeCase] = await testDb().prisma.$queryRaw<
      { handler: string | null; revision: number }[]
    >`SELECT handler_user_id AS handler, case_revision::integer AS revision
        FROM dispute_cases WHERE id = ${caseId}::uuid`;
    expect(disputeCase).toEqual({ handler: null, revision: 1 });
    expect(
      await testDb().prisma.$queryRaw`
        SELECT event_type::text AS type, from_user_id AS "from", actor_user_id AS actor,
               release_reason::text AS reason, occurred_at AS "occurredAt"
          FROM dispute_handler_events WHERE case_id = ${caseId}::uuid`,
    ).toEqual([
      {
        type: 'RELEASED',
        from: handler.userId,
        actor: null,
        reason: 'HANDLER_REMOVED',
        occurredAt: minutesFrom(snapshot, -20),
      },
    ]);
    expect(lastLine('restore.replayed', from)).toMatchObject({ ended: 4 });
    await stored.cleanUp();
  });

  it.each(['organization', 'workspace'] as const)(
    'stops with exit 3 naming the %s, and rolls back steps 2 and 3, when its last owner would go',
    async (scope) => {
      const { owner, ownerEpisodeId, organizationId, workspaceId, workspaceOwner } =
        await organizationScene();
      const member = await actorIn(organizationId, 'member');
      const person = await account();
      const snapshot = await snapshotTime();
      const at = minutesFrom(snapshot, -30);
      const stored = entries();
      await stored.put(
        scope === 'organization'
          ? {
              type: 'MEMBERSHIP_DEACTIVATED',
              occurredAt: at,
              userId: owner.userId,
              organizationId,
              membershipId: String(ownerEpisodeId),
            }
          : {
              type: 'MEMBERSHIP_ENDED',
              occurredAt: at,
              userId: workspaceOwner.userId,
              organizationId,
              workspaceId,
              membershipId: String(workspaceOwner.workspaceEpisodeId),
            },
      );
      await stored.put({
        type: 'MEMBERSHIP_ENDED',
        occurredAt: at,
        userId: member.userId,
        organizationId,
        membershipId: String(member.episodeId),
      });
      await stored.put({ type: 'PASSWORD_CHANGED', occurredAt: at, userId: person.userId });
      const from = logMark();

      try {
        expect(await runRestore(snapshot)).toBe(EXIT.OWNER_STOP);

        expect(lastLine('restore.stopped', from)).toEqual({
          code: 'OWNER_STOP',
          organizationIds: scope === 'organization' ? [organizationId] : [],
          workspaceIds: scope === 'workspace' ? [workspaceId] : [],
        });
        expect(await organizationEpisode(ownerEpisodeId)).toMatchObject(ACTIVE);
        expect(await workspaceEpisode(workspaceOwner.workspaceEpisodeId)).toMatchObject(ACTIVE);
        expect(await organizationEpisode(member.episodeId)).toMatchObject(ACTIVE);
        expect(await credentialOf(person.userId)).toMatchObject({ requiresReset: false });
        // Step 1 is committed before the replay and stays.
        expect(await liveSessions(person.userId)).toBe(0);
        expect(logged('restore.replayed', from)).toEqual([]);
      } finally {
        await stored.cleanUp();
      }
    },
  );
});

describe('step 3: passwords changed after the snapshot', () => {
  it('requires a reset of a password changed or reset in the window, and of no other', async () => {
    const changed = await account();
    const resetBefore = await account();
    const googleOnly = await googleOnlyUser();
    const snapshot = await snapshotTime();
    const stored = entries();
    await stored.put({
      type: 'PASSWORD_CHANGED',
      occurredAt: minutesFrom(snapshot, -30),
      userId: changed.userId,
    });
    await stored.put({
      type: 'PASSWORD_RESET',
      occurredAt: minutesFrom(snapshot, -61),
      userId: resetBefore.userId,
    });
    // A person without a password has nothing to reset.
    await stored.put({
      type: 'PASSWORD_RESET',
      occurredAt: minutesFrom(snapshot, 5),
      userId: googleOnly.userId,
    });
    const from = logMark();

    expect(await runRestore(snapshot)).toBe(EXIT.DONE);

    expect(await credentialOf(changed.userId)).toMatchObject({ requiresReset: true });
    expectError(await signIn(changed.email), 'PASSWORD_RESET_REQUIRED', 403);
    expect(await credentialOf(resetBefore.userId)).toMatchObject({ requiresReset: false });
    expectUser(await signIn(resetBefore.email), 200);
    expect(await credentialOf(googleOnly.userId)).toBeUndefined();
    expect(lastLine('restore.replayed', from)).toMatchObject({ passwordResets: 1 });
    await stored.cleanUp();
  });
});

describe('a second run', () => {
  it('changes nothing more and exits 0', async () => {
    const { organizationId, workspaceId } = await organizationScene();
    const member = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
    const handler = await workspaceActorIn(workspaceId, organizationId, 'workspace owner');
    const boardId = await insertBoard(fixtureClient(), {
      workspaceId,
      createdByUserId: handler.userId,
    });
    const { cardId } = await insertCard(fixtureClient(), {
      boardId,
      createdByUserId: handler.userId,
      assigneeUserId: member.userId,
    });
    await insertDisputeCase(fixtureClient(), { cardId, handlerUserId: handler.userId });
    const person = await account();
    const snapshot = await snapshotTime();
    const at = minutesFrom(snapshot, -30);
    const stored = entries();
    await stored.put({
      type: 'MEMBERSHIP_ENDED',
      occurredAt: at,
      userId: handler.userId,
      organizationId,
      membershipId: String(handler.episodeId),
    });
    await stored.put({
      type: 'MEMBERSHIP_DEACTIVATED',
      occurredAt: at,
      userId: member.userId,
      organizationId,
      membershipId: String(member.episodeId),
    });
    await stored.put({
      type: 'REVIEWER_REVOKED',
      occurredAt: at,
      userId: member.userId,
      organizationId,
      workspaceId,
      membershipId: String(member.workspaceEpisodeId),
    });
    await stored.put({ type: 'PASSWORD_RESET', occurredAt: at, userId: person.userId });
    expect(await runRestore(snapshot)).toBe(EXIT.DONE);
    const first = await restoreSnapshot();
    const from = logMark();

    expect(await runRestore(snapshot)).toBe(EXIT.DONE);

    expect(await restoreSnapshot()).toEqual(first);
    expect(lastLine('restore.invalidated', from)).toEqual({
      sessions: 0,
      invitations: 0,
      authTokens: 0,
      emailJobs: 0,
    });
    expect(lastLine('restore.replayed', from)).toEqual({
      ended: 0,
      deactivated: 0,
      reviewerRevoked: 0,
      passwordResets: 0,
    });
    await stored.cleanUp();
  });
});

describe('the snapshot time', () => {
  it.each([
    ['20261218T095712.123456Z', '2026-12-18T09:57:12.124Z'],
    ['20261218T095712.123000Z', '2026-12-18T09:57:12.123Z'],
    ['20261218T095712.000001Z', '2026-12-18T09:57:12.001Z'],
    ['2026-12-18T09:57:12.123Z', '2026-12-18T09:57:12.123Z'],
    ['2026-12-18T09:57:12Z', '2026-12-18T09:57:12.000Z'],
    ['20261231T235959.999999Z', '2027-01-01T00:00:00.000Z'],
  ])('reads %s as %s, a fraction below a millisecond rounded up', (value, expected) => {
    expect(parseSnapshotTime(value)?.toISOString()).toBe(expected);
  });

  it.each([
    undefined,
    '',
    '2026-12-18T09:57:12+07:00',
    '2026-12-18T09:57:12.123',
    '2026-02-30T00:00:00Z',
    '20261218T095712.1234567Z',
    '2026-12-18 09:57:12Z',
    'backups/20261218T095712.123456Z--20261218T095713.123456Z.dump',
  ])('refuses %p', (value) => {
    expect(parseSnapshotTime(value)).toBeUndefined();
  });

  it('refuses a time after the database clock: exit 1, nothing changed', async () => {
    await account();
    const before = await restoreSnapshot();
    const from = logMark();

    expect(await runRestore(minutesFrom(await databaseNow(), 1))).toBe(EXIT.FAILED);

    expect(await restoreSnapshot()).toEqual(before);
    expect(lastLine('restore.refused', from)).toEqual({ code: 'SNAPSHOT_IN_FUTURE' });
  });
});

describe('the writer and the reader', () => {
  it('replays the entries a real removal wrote', async () => {
    const { owner, organizationId, workspaceId } = await organizationScene();
    const member = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
    const application = appGet(OperationsStorage);
    const put = application.put.bind(application);
    const keys: string[] = [];
    // The command's own entries, its bytes and keys as written, go to the spec's bucket.
    jest.spyOn(application, 'put').mockImplementation((key, ...rest) => {
      if (!key.startsWith('security-journal/')) return put(key, ...rest);
      keys.push(key);
      return toolGet(OperationsStorage).put(key, ...rest);
    });
    expect(
      (
        await as(owner.token).post(
          `/organizations/${organizationId}/members/${String(member.episodeId)}/remove`,
        )
      ).status,
    ).toBe(200);
    expect(keys).toHaveLength(2);
    // The restored database: the rows as they were before the removal.
    await testDb().prisma.$executeRaw`
      UPDATE organization_memberships SET status = 'ACTIVE', end_reason = NULL, ended_at = NULL
       WHERE id = ${member.episodeId}::uuid`;
    await testDb().prisma.$executeRaw`
      UPDATE workspace_memberships SET status = 'ACTIVE', end_reason = NULL, ended_at = NULL
       WHERE id = ${member.workspaceEpisodeId}::uuid`;

    expect(await runRestore(await databaseNow())).toBe(EXIT.DONE);

    expect(await organizationEpisode(member.episodeId)).toMatchObject({
      status: 'ENDED',
      endReason: 'REMOVED',
    });
    expect(await workspaceEpisodesOf(member.userId)).toEqual([
      expect.objectContaining({ status: 'ENDED', endReason: 'ORGANIZATION_ENDED' }),
    ]);
    await Promise.all(keys.map(removeEntry));
  });
});

describe('the log', () => {
  const ALLOWED = new Set([
    'code',
    'reason',
    'organizationIds',
    'workspaceIds',
    'snapshotFinishedAt',
    'replayFrom',
    'securityEntries',
    'deletionEntries',
    'sessions',
    'invitations',
    'authTokens',
    'emailJobs',
    'ended',
    'deactivated',
    'reviewerRevoked',
    'passwordResets',
  ]);
  const CODE = /^[A-Z_]+$/;
  const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

  it('holds counts, codes, times and IDs only, and no secret', () => {
    const events = [
      'restore.refused',
      'restore.started',
      'restore.journals_read',
      'restore.invalidated',
      'restore.replayed',
      'restore.stopped',
      'restore.finished',
    ];
    const lines = events.flatMap((event) => logged(event));
    expect(lines.length).toBeGreaterThan(20);
    for (const line of lines) {
      for (const [field, value] of Object.entries(fieldsOf(line))) {
        expect(ALLOWED.has(field) ? field : `unexpected field ${field}`).toBe(field);
        const values: unknown[] = Array.isArray(value) ? value : [value];
        for (const item of values) {
          expect(
            typeof item === 'number' ||
              (typeof item === 'string' && (CODE.test(item) || ID.test(item) || TIME.test(item))),
          ).toBe(true);
        }
      }
    }
    expectNoSecretLogged();
  });
});
