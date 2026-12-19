// The restore tool's security steps (System Design §5.3, §5.4.4), on this worker's harness
// database and the Compose MinIO, with a journal bucket of the spec's own (support/restore.ts). The
// restored database is the rows as the test leaves them; the snapshot's finish time is set from the
// database clock and each entry's time relative to it, so the replay window (the snapshot minus
// one hour) is exact to the minute. Every rule is read back from committed rows, and through the
// API where a person would notice it: an old session, a reset link, a password sign-in.
import { Client } from 'pg';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { OperationsStorage, StorageUnavailable } from '../../src/common/storage/storage.service';
import { runInTransaction } from '../../src/common/database/transaction';
import type { JournalEntry } from '../../src/modules/restore/journal-reader';
import { EXIT, parseSnapshotTime } from '../../src/modules/restore/restore-steps';
import { replayRevocations } from '../../src/modules/restore/security-replay';
import { BUILD_AND_START_TIMEOUT_MS, buildApi } from '../support/api-process';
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
  gmailAddress,
  googleIdToken,
  googleOnlyUser,
  latestToken,
  liveSessions,
  logged,
  logMark,
  newSession,
  NEW_PASSWORD,
  ownedOrganization,
  PASSWORD,
  recordSecret,
  setupGovernanceApp,
  signIn,
  testDb,
  verifiedAccount,
  workspaceActorIn,
  workspaceEpisodesOf,
  workspaceIn,
} from '../support/governance-app';
import {
  databaseNow,
  minutesFrom,
  putEntry,
  hideEntry,
  putText,
  removeEntry,
  restoreSnapshot,
  runBuiltTool,
  runRestore,
  setupRestoreTool,
  type TestEntry,
  toolGet,
} from '../support/restore';

jest.setTimeout(60_000);

setupGovernanceApp({ google: true });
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

async function membershipEvents(): Promise<number> {
  const [row] = await testDb().prisma.$queryRaw<{ count: number }[]>`
    SELECT count(*)::int AS count FROM membership_events`;
  return row?.count ?? -1;
}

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
  it.each([
    ['security-journal/', 'list'],
    ['deletion-journal/', 'list'],
    ['security-journal/', 'listVersions'],
    ['deletion-journal/', 'listVersions'],
  ] as const)(
    'exits 2 and changes nothing when %s cannot be listed by %s',
    async (failing, method) => {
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
      const refused = () => Promise.reject(new StorageUnavailable('FAILED'));
      if (method === 'list') {
        const list = storage.list.bind(storage);
        jest
          .spyOn(storage, 'list')
          .mockImplementation((prefix, ...rest) =>
            prefix === failing ? refused() : list(prefix, ...rest),
          );
      } else {
        const listVersions = storage.listVersions.bind(storage);
        jest
          .spyOn(storage, 'listVersions')
          .mockImplementation((prefix, ...rest) =>
            prefix === failing ? refused() : listVersions(prefix, ...rest),
          );
      }
      const before = await restoreSnapshot();
      const from = logMark();

      expect(await runRestore(await databaseNow())).toBe(EXIT.JOURNAL_UNREADABLE);

      expect(await restoreSnapshot()).toEqual(before);
      expect(lastLine('restore.stopped', from)).toEqual({
        code: 'JOURNAL_UNREADABLE',
        reason: 'LIST_FAILED',
      });
      jest.restoreAllMocks();
      await stored.cleanUp();
    },
  );

  // Object Lock keeps the version, but a delete without a version ID hides it from a listing.
  it('exits 2 and changes nothing when an entry of the window is hidden behind a delete marker', async () => {
    const { organizationId, workspaceOwner } = await organizationScene();
    await account();
    const now = await databaseNow();
    const key = await putEntry({
      type: 'MEMBERSHIP_ENDED',
      occurredAt: now,
      userId: workspaceOwner.userId,
      organizationId,
      membershipId: String(workspaceOwner.episodeId),
    });
    await hideEntry(key);
    const before = await restoreSnapshot();
    const from = logMark();
    try {
      expect(await runRestore(now)).toBe(EXIT.JOURNAL_UNREADABLE);

      expect(await restoreSnapshot()).toEqual(before);
      expect(lastLine('restore.stopped', from)).toEqual({
        code: 'JOURNAL_UNREADABLE',
        reason: 'DELETED_ENTRY',
      });
    } finally {
      await removeEntry(key);
    }
  });

  it('reads past an entry hidden on a day before the window, as the lifecycle rule hides old ones', async () => {
    const { organizationId, workspaceOwner } = await organizationScene();
    const now = await databaseNow();
    const key = await putEntry({
      type: 'MEMBERSHIP_ENDED',
      occurredAt: minutesFrom(now, -3 * 24 * 60),
      userId: workspaceOwner.userId,
      organizationId,
      membershipId: String(workspaceOwner.episodeId),
    });
    await hideEntry(key);
    const from = logMark();
    try {
      expect(await runRestore(now)).toBe(EXIT.DONE);
      expect(lastLine('restore.journals_read', from)).toMatchObject({ hiddenEntries: 1 });
    } finally {
      await removeEntry(key);
    }
  });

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
  // The reader refuses a reviewer revocation without its workspace; the step itself must not
  // depend on that, so an entry marked for replay that no branch applies fails the step.
  it('fails and rolls back on an entry marked for replay that no branch applies', async () => {
    const { organizationId, workspaceOwner } = await organizationScene();
    const entries: JournalEntry[] = [
      {
        type: 'MEMBERSHIP_ENDED',
        occurredAt: await databaseNow(),
        userId: workspaceOwner.userId,
        organizationId,
        membershipId: String(workspaceOwner.episodeId),
      },
      {
        type: 'REVIEWER_REVOKED',
        occurredAt: await databaseNow(),
        userId: workspaceOwner.userId,
        organizationId,
        membershipId: String(workspaceOwner.episodeId),
      },
    ];
    const before = await restoreSnapshot();

    await expect(
      runInTransaction(testDb().prisma, (context) => replayRevocations(context, entries), {
        label: 'restore.replay',
      }),
    ).rejects.toThrow('A revocation of the journal has no replay branch.');

    expect(await restoreSnapshot()).toEqual(before);
  });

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
    const storage = toolGet(OperationsStorage);
    const listed = jest.spyOn(storage, 'list');
    const read = jest.spyOn(storage, 'get');
    const eventsBefore = await membershipEvents();
    const from = logMark();

    expect(await runRestore(snapshot)).toBe(EXIT.DONE);

    // The operator names the snapshot: the tool lists the two journals only and logs its window.
    expect(listed.mock.calls.map(([prefix]) => prefix).sort()).toEqual([
      'deletion-journal/',
      'security-journal/',
    ]);
    expect(read.mock.calls.every(([key]) => key.startsWith('security-journal/'))).toBe(true);
    expect(lastLine('restore.started', from)).toEqual({
      snapshotFinishedAt: snapshot.toISOString(),
      replayFrom: at(-60).toISOString(),
    });
    // The replay writes no membership event: the history after the snapshot has no real actor.
    expect(await membershipEvents()).toBe(eventsBefore);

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

  it('ends or deactivates the episode an entry names, without a membership event, and releases the cases its person handles', async () => {
    const { owner, organizationId, workspaceId, workspaceOwner } = await organizationScene();
    const removed = await workspaceActorIn(workspaceId, organizationId, 'workspace owner');
    const deactivated = await workspaceActorIn(workspaceId, organizationId, 'workspace owner');
    const suspended = await workspaceActorIn(workspaceId, organizationId, 'workspace owner');
    const member = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
    const boardId = await insertBoard(fixtureClient(), {
      workspaceId,
      createdByUserId: owner.userId,
    });
    const caseOf = async (handler: { userId: string }) => {
      const { cardId } = await insertCard(fixtureClient(), {
        boardId,
        createdByUserId: owner.userId,
        assigneeUserId: member.userId,
      });
      return (await insertDisputeCase(fixtureClient(), { cardId, handlerUserId: handler.userId }))
        .caseId;
    };
    const removedCase = await caseOf(removed);
    const deactivatedCase = await caseOf(deactivated);
    const suspendedCase = await caseOf(suspended);
    const snapshot = await snapshotTime();
    const at = minutesFrom(snapshot, -20);
    const stored = entries();
    const ofWorkspace = (actor: { userId: string; workspaceEpisodeId: string | null }) => ({
      occurredAt: at,
      userId: actor.userId,
      organizationId,
      workspaceId,
      membershipId: String(actor.workspaceEpisodeId),
    });
    await stored.put({ type: 'MEMBERSHIP_ENDED', ...ofWorkspace(removed) });
    await stored.put({ type: 'MEMBERSHIP_DEACTIVATED', ...ofWorkspace(deactivated) });
    // An organization deactivation: the person's workspace episode stays, their access ends.
    await stored.put({
      type: 'MEMBERSHIP_DEACTIVATED',
      occurredAt: at,
      userId: suspended.userId,
      organizationId,
      membershipId: String(suspended.episodeId),
    });
    const eventsBefore = await membershipEvents();

    expect(await runRestore(snapshot)).toBe(EXIT.DONE);

    expect(await membershipEvents()).toBe(eventsBefore);
    expect(await organizationEpisode(suspended.episodeId)).toMatchObject({
      status: 'DEACTIVATED',
      deactivatedAt: at,
    });
    expect(await workspaceEpisode(suspended.workspaceEpisodeId)).toMatchObject(ACTIVE);

    expect(await workspaceEpisode(removed.workspaceEpisodeId)).toEqual({
      status: 'ENDED',
      endReason: 'REMOVED',
      deactivatedAt: null,
      endedAt: at,
      reviewerEligible: false,
    });
    expect(await workspaceEpisode(deactivated.workspaceEpisodeId)).toMatchObject({
      status: 'DEACTIVATED',
      deactivatedAt: at,
    });
    // The organization episodes are not the workspace entries' scope.
    expect(await organizationEpisode(removed.episodeId)).toMatchObject(ACTIVE);
    expect(await organizationEpisode(deactivated.episodeId)).toMatchObject(ACTIVE);
    expect(await workspaceEpisode(workspaceOwner.workspaceEpisodeId)).toMatchObject(ACTIVE);
    for (const [caseId, handler, reason] of [
      [removedCase, removed, 'HANDLER_REMOVED'],
      [deactivatedCase, deactivated, 'HANDLER_DEACTIVATED'],
      [suspendedCase, suspended, 'HANDLER_DEACTIVATED'],
    ] as const) {
      expect(
        await testDb().prisma.$queryRaw`
          SELECT d.handler_user_id AS handler, d.case_revision::integer AS revision,
                 e.event_type::text AS type, e.from_user_id AS "from", e.actor_user_id AS actor,
                 e.release_reason::text AS reason, e.occurred_at AS "occurredAt"
            FROM dispute_cases d JOIN dispute_handler_events e ON e.case_id = d.id
           WHERE d.id = ${caseId}::uuid`,
      ).toEqual([
        {
          handler: null,
          revision: 1,
          type: 'RELEASED',
          from: handler.userId,
          actor: null,
          reason,
          occurredAt: at,
        },
      ]);
    }
    await stored.cleanUp();
  });

  it('reads a window from exactly one hour before the snapshot, on the UTC day before it and every day after', async () => {
    const { organizationId } = await organizationScene();
    const [onEdge, justBefore, earlierDay, snapshotDay, today] = [
      await actorIn(organizationId, 'member'),
      await actorIn(organizationId, 'member'),
      await actorIn(organizationId, 'member'),
      await actorIn(organizationId, 'member'),
      await actorIn(organizationId, 'member'),
    ];
    // A backup that finished half an hour after midnight UTC yesterday, as the 00:00 run does.
    const now = await databaseNow();
    const midnight = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1),
    );
    const snapshot = minutesFrom(midnight, 30);
    const edge = minutesFrom(snapshot, -60);
    const stored = entries();
    for (const [actor, occurredAt] of [
      [onEdge, edge],
      [justBefore, new Date(edge.getTime() - 1)],
      [earlierDay, minutesFrom(midnight, -15)],
      [snapshotDay, minutesFrom(midnight, 10)],
      [today, minutesFrom(now, -1)],
    ] as const) {
      await stored.put({
        type: 'MEMBERSHIP_ENDED',
        occurredAt,
        userId: actor.userId,
        organizationId,
        membershipId: String(actor.episodeId),
      });
    }

    expect(await runRestore(snapshot)).toBe(EXIT.DONE);

    expect(await organizationEpisode(onEdge.episodeId)).toMatchObject({
      status: 'ENDED',
      endedAt: edge,
    });
    expect(await organizationEpisode(justBefore.episodeId)).toMatchObject(ACTIVE);
    // Each of the three UTC days of the window is read: its first, the snapshot's and today.
    for (const actor of [earlierDay, snapshotDay, today]) {
      expect(await organizationEpisode(actor.episodeId)).toMatchObject({ status: 'ENDED' });
    }
    await stored.cleanUp();
  });

  // Every way a replay can take a scope's last effective owner: an entry of the scope itself, the
  // cascade of an organization removal, and an organization episode no longer ACTIVE.
  it.each([
    ['the organization', 'an organization deactivation of its owner'],
    ['the workspace', 'a workspace removal of its owner'],
    ['the workspace', 'a workspace deactivation of its owner'],
    ['the workspace', 'an organization removal of its owner, through the cascade'],
    ['the workspace', 'an organization deactivation of its owner'],
  ] as const)(
    'stops with exit 3 naming %s, and rolls back steps 2 and 3, after %s',
    async (named, cause) => {
      const { owner, ownerEpisodeId, organizationId, workspaceId, workspaceOwner } =
        await organizationScene();
      const member = await actorIn(organizationId, 'member');
      const person = await account();
      const snapshot = await snapshotTime();
      const at = minutesFrom(snapshot, -30);
      const stored = entries();
      const ofOrganization = (actor: { userId: string; episodeId: string | null }) => ({
        occurredAt: at,
        userId: actor.userId,
        organizationId,
        membershipId: String(actor.episodeId),
      });
      await stored.put(
        named === 'the organization'
          ? {
              type: 'MEMBERSHIP_DEACTIVATED',
              ...ofOrganization({ ...owner, episodeId: ownerEpisodeId }),
            }
          : cause.startsWith('a workspace')
            ? {
                type: cause.includes('removal') ? 'MEMBERSHIP_ENDED' : 'MEMBERSHIP_DEACTIVATED',
                occurredAt: at,
                userId: workspaceOwner.userId,
                organizationId,
                workspaceId,
                membershipId: String(workspaceOwner.workspaceEpisodeId),
              }
            : {
                type: cause.startsWith('an organization removal')
                  ? 'MEMBERSHIP_ENDED'
                  : 'MEMBERSHIP_DEACTIVATED',
                ...ofOrganization(workspaceOwner),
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
          organizationIds: named === 'the organization' ? [organizationId] : [],
          workspaceIds: named === 'the workspace' ? [workspaceId] : [],
        });
        expect(await organizationEpisode(ownerEpisodeId)).toMatchObject(ACTIVE);
        expect(await organizationEpisode(workspaceOwner.episodeId)).toMatchObject(ACTIVE);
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
  it.each([
    ['PASSWORD_CHANGED', 'PASSWORD_RESET'],
    ['PASSWORD_RESET', 'PASSWORD_CHANGED'],
  ])(
    'requires a reset after a %s in the window, and none after a %s before it',
    async (inside, before) => {
      const changed = await account();
      const resetBefore = await account();
      const googleOnly = await googleOnlyUser();
      const snapshot = await snapshotTime();
      const stored = entries();
      await stored.put({
        type: inside,
        occurredAt: minutesFrom(snapshot, -30),
        userId: changed.userId,
      });
      await stored.put({
        type: before,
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
    },
  );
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

  it('reads and replays the entries of every other real command that writes one', async () => {
    const { owner, organizationId, workspaceId, workspaceOwner } = await organizationScene();
    const [deactivated, reviewer, leaving] = [
      await workspaceActorIn(workspaceId, organizationId, 'workspace member'),
      await workspaceActorIn(workspaceId, organizationId, 'workspace member'),
      await workspaceActorIn(workspaceId, organizationId, 'workspace member'),
    ];
    const suspended = await actorIn(organizationId, 'member');
    const changing = await verifiedAccount();
    const linking = await verifiedAccount();
    const resetting = await account();
    const leavingSession = await account();
    const reviewerPath = `/workspaces/${workspaceId}/members/${String(reviewer.workspaceEpisodeId)}`;
    expect((await as(workspaceOwner.token).post(`${reviewerPath}/grant-reviewer`)).status).toBe(
      200,
    );
    expect((await api().post('/auth/password-reset').send({ email: resetting.email })).status).toBe(
      202,
    );
    const resetToken = await latestToken(resetting.userId, 'PASSWORD_RESET');
    await newSession(changing.email);
    const started = await api().post('/me/google-link/start').set('Cookie', cookie(linking.token));
    const nonce = recordSecret((started.body as { data: { nonce: string } }).data.nonce);
    const idToken = await googleIdToken({ email: gmailAddress(), nonce });
    const application = appGet(OperationsStorage);
    const put = application.put.bind(application);
    const keys: string[] = [];
    jest.spyOn(application, 'put').mockImplementation((key, ...rest) => {
      if (!key.startsWith('security-journal/')) return put(key, ...rest);
      keys.push(key);
      return toolGet(OperationsStorage).put(key, ...rest);
    });
    const workspaceMember = (actor: { workspaceEpisodeId: string | null }) =>
      `/workspaces/${workspaceId}/members/${String(actor.workspaceEpisodeId)}`;
    for (const response of [
      await as(workspaceOwner.token).post(`${workspaceMember(deactivated)}/deactivate`),
      await as(workspaceOwner.token).post(`${reviewerPath}/revoke-reviewer`),
      await as(leaving.token).post(`/workspaces/${workspaceId}/leave`),
      await as(owner.token).post(
        `/organizations/${organizationId}/members/${String(suspended.episodeId)}/deactivate`,
      ),
      await api()
        .put('/me/password')
        .set('Cookie', cookie(changing.token))
        .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD }),
      await api()
        .post('/auth/password-reset/confirm')
        .send({ token: resetToken, newPassword: NEW_PASSWORD }),
      await api().post('/auth/logout').set('Cookie', cookie(leavingSession.token)),
      await api().post('/me/google-link').set('Cookie', cookie(linking.token)).send({ idToken }),
    ]) {
      expect(response.status).toBeLessThan(300);
    }
    jest.restoreAllMocks();
    const types = await Promise.all(
      keys.map(async (key) => {
        const { body } = await toolGet(OperationsStorage).get(key);
        const chunks: Buffer[] = [];
        for await (const chunk of body) chunks.push(Buffer.from(chunk as Uint8Array));
        return (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { type: string }).type;
      }),
    );
    // Every type the writer has.
    expect([...new Set(types)].sort()).toEqual([
      'GOOGLE_LINKED',
      'MEMBERSHIP_DEACTIVATED',
      'MEMBERSHIP_ENDED',
      'PASSWORD_CHANGED',
      'PASSWORD_RESET',
      'REVIEWER_REVOKED',
      'SESSION_REVOKED',
    ]);
    // The restored database: the rows as they were before the commands.
    await testDb().prisma.$executeRaw`
      UPDATE workspace_memberships
         SET status = 'ACTIVE', deactivated_at = NULL, end_reason = NULL, ended_at = NULL
       WHERE id = ANY(${[deactivated, leaving].map((actor) => actor.workspaceEpisodeId)}::uuid[])`;
    await testDb().prisma.$executeRaw`
      UPDATE workspace_memberships SET reviewer_eligible = true
       WHERE id = ${reviewer.workspaceEpisodeId}::uuid`;
    await testDb().prisma.$executeRaw`
      UPDATE organization_memberships SET status = 'ACTIVE', deactivated_at = NULL
       WHERE id = ${suspended.episodeId}::uuid`;

    expect(await runRestore(await databaseNow())).toBe(EXIT.DONE);

    expect(await workspaceEpisode(deactivated.workspaceEpisodeId)).toMatchObject({
      status: 'DEACTIVATED',
    });
    expect(await workspaceEpisode(reviewer.workspaceEpisodeId)).toMatchObject({
      ...ACTIVE,
      reviewerEligible: false,
    });
    // The journal does not say the person left: the replay ends the episode as REMOVED.
    expect(await workspaceEpisode(leaving.workspaceEpisodeId)).toMatchObject({
      status: 'ENDED',
      endReason: 'REMOVED',
    });
    expect(await organizationEpisode(suspended.episodeId)).toMatchObject({ status: 'DEACTIVATED' });
    for (const person of [changing, resetting]) {
      expect(await credentialOf(person.userId)).toMatchObject({ requiresReset: true });
    }
    await Promise.all(keys.map(removeEntry));
  });
});

describe('the built tool', () => {
  // The runbook reads only the process's exit code, as a number: run dist/restore.js as the
  // operator does and compare with the numbers themselves, never with the EXIT constant.
  beforeAll(() => buildApi(), BUILD_AND_START_TIMEOUT_MS);

  const FAKE_DATABASE_PASSWORD = 'fake-restore-password';

  const runBuilt = runBuiltTool;

  const at = async () => ['--snapshot-finished-at', (await snapshotTime()).toISOString()];

  it('exits 0 after a run that finished', async () => {
    const { code, events } = await runBuilt(await at());

    expect({ code, events }).toEqual({
      code: 0,
      events: [
        'restore.started',
        'restore.journals_read',
        'restore.invalidated',
        'restore.replayed',
        'restore.cards_purged',
        'restore.attachments_verified',
        'restore.anchors_verified',
        'restore.finished',
      ],
    });
  });

  it('exits 1 when a step fails in the database, with the replay rolled back and step 1 kept', async () => {
    // A real failure inside the replay's transaction: the tool's connections wait at most one
    // second for a lock (lock_timeout through the connection's options), and another connection
    // holds the password row that step 3 updates, after step 2 has written its episode.
    const { owner, organizationId } = await organizationScene();
    const member = await actorIn(organizationId, 'member');
    expect(await liveSessions(member.userId)).toBeGreaterThan(0);
    const args = await at();
    const occurredAt = minutesFrom(new Date(args[1] ?? ''), -5);
    const keys = [
      await putEntry({
        type: 'MEMBERSHIP_ENDED',
        occurredAt,
        userId: member.userId,
        organizationId,
        membershipId: String(member.episodeId),
      }),
      await putEntry({ type: 'PASSWORD_CHANGED', occurredAt, userId: owner.userId }),
    ];
    const holder = new Client({ connectionString: testDb().url });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM password_credentials WHERE user_id = $1 FOR UPDATE', [
        owner.userId,
      ]);
      const url = new URL(testDb().url);
      url.searchParams.set('options', '-c lock_timeout=1000');

      const { code, events } = await runBuilt(args, { DATABASE_URL: url.toString() });

      expect(code).toBe(1);
      expect(events).toContain('restore.invalidated');
      expect(events).not.toContain('restore.replayed');
      expect(events).not.toContain('restore.finished');
      expect(await organizationEpisode(member.episodeId)).toMatchObject(ACTIVE);
      expect(await credentialOf(owner.userId)).toMatchObject({ requiresReset: false });
      expect(await liveSessions(member.userId)).toBe(0);
    } finally {
      await holder.query('ROLLBACK');
      await holder.end();
      await Promise.all(keys.map(removeEntry));
    }
  });

  it.each([
    [[]],
    [['--snapshot-finished-at']],
    [['--snapshot-finished-at', '2026-02-30T00:00:00Z']],
    [['--snapshot-finished-at', '2026-12-18T09:57:12Z', '--dry-run']],
    [['--dry-run', '--snapshot-finished-at', '2026-12-18T09:57:12Z']],
  ])('exits 1 before any step on the arguments %p', async (args) => {
    const { code, events } = await runBuilt(args);

    expect({ code, events }).toEqual({ code: 1, events: ['restore.refused'] });
  });

  it.each([
    [
      'the database cannot be reached',
      {
        DATABASE_URL: `postgresql://workaholyx:${FAKE_DATABASE_PASSWORD}@127.0.0.1:1/workaholyx`,
      },
    ],
    ['the environment is invalid', { S3_BUCKET_OPERATIONS: '' }],
  ])('exits 1 when %s, before any step', async (_, env) => {
    const { code, events, text } = await runBuilt(await at(), env);

    expect(code).toBe(1);
    expect(events).not.toContain('restore.invalidated');
    expect(events).not.toContain('restore.finished');
    expect(text).not.toContain(FAKE_DATABASE_PASSWORD);
  });

  it('exits 2 when a journal cannot be listed', async () => {
    const { code, events } = await runBuilt(await at(), {
      S3_BUCKET_OPERATIONS: `workaholyx-test-missing-${uuidv7()}`,
    });

    expect(code).toBe(2);
    // The storage layer logs each list that failed; the two lists run in parallel, so its lines
    // fall anywhere among the tool's own.
    expect(events.filter((event) => event !== 'storage.failed')).toEqual([
      'restore.started',
      'restore.stopped',
    ]);
    expect(events).toContain('storage.failed');
  });

  it('exits 1 after the security steps when the attachments bucket cannot be listed', async () => {
    const { code, events } = await runBuilt(await at(), {
      S3_BUCKET_ATTACHMENTS: `workaholyx-test-missing-${uuidv7()}`,
    });

    expect(code).toBe(1);
    expect(events.filter((event) => event !== 'storage.failed')).toEqual([
      'restore.started',
      'restore.journals_read',
      'restore.invalidated',
      'restore.replayed',
      'restore.cards_purged',
      'restore.stopped',
    ]);
    expect(events).toContain('storage.failed');
  });

  it('exits 3 when a scope would lose its last owner', async () => {
    const { owner, ownerEpisodeId, organizationId } = await organizationScene();
    const args = await at();
    const key = await putEntry({
      type: 'MEMBERSHIP_ENDED',
      occurredAt: minutesFrom(new Date(args[1] ?? ''), -5),
      userId: owner.userId,
      organizationId,
      membershipId: String(ownerEpisodeId),
    });
    try {
      const { code, events } = await runBuilt(args);

      expect({ code, events }).toEqual({
        code: 3,
        events: [
          'restore.started',
          'restore.journals_read',
          'restore.invalidated',
          'restore.stopped',
        ],
      });
      expect(await organizationEpisode(ownerEpisodeId)).toMatchObject(ACTIVE);
    } finally {
      await removeEntry(key);
    }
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
    'hiddenEntries',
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
