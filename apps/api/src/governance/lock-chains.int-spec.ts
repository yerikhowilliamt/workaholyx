// Barrier evidence for the governance lock chains on real PostgreSQL (System
// Design §4.8.3, §9.2; B1.15 stop point). Each interleaving is forced with the
// B0.8 Barrier at a runInTransaction hook point; PostgreSQL itself proves the
// waiting (pg_stat_activity and pg_blocking_pids through waitUntilBlocked, an
// ungranted pg_locks row, NOWAIT probes), and the committed state is read
// afterwards from a connection outside both transactions. No sleeps, no two
// unsynchronised promises.
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import type { PrismaClient } from '../database/prisma-client.js';
import {
  LockOrderError,
  runInTransaction,
  type LockRequest,
  type Transaction,
  type TransactionOptions,
} from '../database/transaction.js';
import { uuidv7 } from '../database/uuidv7.js';
import { Barrier } from '../testing/barrier.js';
import { createWorkerClient } from '../testing/integration/database.js';
import {
  createOrganization,
  createOrganizationMembership,
  createWorkspace,
} from '../testing/integration/governance-factories.js';
import { createUser } from '../testing/integration/identity-factories.js';
import {
  backendPid,
  canLockRow,
  deferred,
  ungrantedLocks,
  waitUntilBlocked,
} from '../testing/integration/postgres-locks.js';
import {
  acquireLockChain,
  lockInvitationScope,
  lockMembershipCascade,
  lockProtectedWrite,
  lockWorkspaceSettings,
  MEMBERSHIP_CASCADE_CHAIN,
} from './lock-chains.js';

const TIMEOUT_MS = 30_000;

let db: PrismaClient;
let other: PrismaClient;
let third: PrismaClient;
let observer: PrismaClient;

beforeAll(() => {
  db = createWorkerClient();
  other = createWorkerClient();
  third = createWorkerClient();
  observer = createWorkerClient();
});

afterAll(async () => {
  await Promise.all([db, other, third, observer].map((client) => client.$disconnect()));
});

/** Records errors runInTransaction logs; a deadlock would be logged here. */
function recordingLogger(): Required<Pick<TransactionOptions, 'logger'>>['logger'] & {
  errors: string[];
} {
  const errors: string[] = [];
  return {
    errors,
    error(message: unknown) {
      errors.push(String(message));
    },
  };
}

/**
 * An organization with an owner and an active member, two workspaces whose
 * IDs ascend (a < b), and a harness counter standing in for a B2 card write.
 */
async function governanceFixture() {
  const owner = await createUser(db);
  const member = await createUser(db);
  const organization = await createOrganization(db, { createdByUserId: owner.id });
  await createOrganizationMembership(db, {
    organizationId: organization.id,
    userId: owner.id,
    role: 'OWNER',
  });
  const memberEpisode = await createOrganizationMembership(db, {
    organizationId: organization.id,
    userId: member.id,
  });
  const ids = [uuidv7(), uuidv7()].sort();
  const lowId = ids[0] ?? '';
  const highId = ids[1] ?? '';
  const base = { organizationId: organization.id, createdByUserId: owner.id };
  const workspaceA = await createWorkspace(db, { ...base, id: lowId });
  const workspaceB = await createWorkspace(db, { ...base, id: highId });
  const counter = await db.harnessCounter.create({ data: { id: uuidv7(), name: uuidv7() } });
  return { organization, memberEpisode, workspaceA, workspaceB, counter };
}

async function counterValue(id: string): Promise<number> {
  return (await observer.harnessCounter.findUniqueOrThrow({ where: { id } })).value;
}

async function episodeStatus(id: string): Promise<string> {
  return (await observer.organizationMembership.findUniqueOrThrow({ where: { id } })).status;
}

/** A checkpoint name for the request at `level`, so a test can see whether it was granted. */
function afterLockAt(level: LockRequest['level'], name: string) {
  return (_tx: unknown, request: LockRequest) => (request.level === level ? name : undefined);
}

describe('governance lock chains: organization access guard', () => {
  it(
    'an exclusive governance lock waits for a holder of the shared guard and is granted only after it commits',
    async () => {
      const { organization, workspaceA, counter } = await governanceFixture();
      const barrier = new Barrier();
      const holderPid = deferred<number>();
      const governancePid = deferred<number>();
      const pending: Promise<unknown>[] = [];
      try {
        // A protected write holds the shared guard and pauses before COMMIT.
        const holder = barrier.track(
          runInTransaction(
            db,
            async (tx) => {
              holderPid.resolve(await backendPid(tx.db));
              expect(await lockProtectedWrite(tx, organization.id)).toBe(true);
              await tx.db.harnessCounter.update({
                where: { id: counter.id },
                data: { value: { increment: 1 } },
              });
            },
            { hooks: barrier.hooks({ beforeCommit: 'holder:before-commit' }) },
          ),
        );
        pending.push(holder);
        await barrier.reached('holder:before-commit');

        // A membership cascade on the same organization.
        barrier.release('governance:organization-granted');
        const governance = barrier.track(
          runInTransaction(
            other,
            async (tx) => {
              governancePid.resolve(await backendPid(tx.db));
              await lockMembershipCascade(tx, organization.id, [workspaceA.id]);
              // Read after the grant: READ COMMITTED sees what committed before it.
              return (await tx.db.harnessCounter.findUniqueOrThrow({ where: { id: counter.id } }))
                .value;
            },
            {
              hooks: barrier.hooks({
                afterLock: afterLockAt('organization', 'governance:organization-granted'),
              }),
            },
          ),
        );
        pending.push(governance);

        const holderBackend = await holderPid.promise;
        const governanceBackend = await governancePid.promise;
        await waitUntilBlocked(observer, governanceBackend, holderBackend);
        expect(await ungrantedLocks(observer, governanceBackend)).toContainEqual({
          locktype: 'transactionid',
          relation: null,
        });
        expect(barrier.hasReached('governance:organization-granted')).toBe(false);
        expect(await counterValue(counter.id)).toBe(0);

        barrier.release('holder:before-commit');
        await holder;
        expect(await governance).toBe(1);
        expect(barrier.hasReached('governance:organization-granted')).toBe(true);
        expect(await counterValue(counter.id)).toBe(1);
      } finally {
        barrier.releaseAll();
        await Promise.allSettled(pending);
      }
    },
    TIMEOUT_MS,
  );

  it(
    'the shared guard waits for an exclusive holder and then sees its committed change',
    async () => {
      const { organization, memberEpisode, workspaceA } = await governanceFixture();
      const barrier = new Barrier();
      const governancePid = deferred<number>();
      const guardPid = deferred<number>();
      const pending: Promise<unknown>[] = [];
      try {
        // A governance change deactivates the member and pauses before COMMIT.
        const governance = barrier.track(
          runInTransaction(
            db,
            async (tx) => {
              governancePid.resolve(await backendPid(tx.db));
              await lockMembershipCascade(tx, organization.id, [workspaceA.id]);
              await tx.db.organizationMembership.update({
                where: { id: memberEpisode.id },
                data: { status: 'DEACTIVATED', deactivatedAt: new Date() },
              });
            },
            { hooks: barrier.hooks({ beforeCommit: 'governance:before-commit' }) },
          ),
        );
        pending.push(governance);
        await barrier.reached('governance:before-commit');

        // A protected write by that member checks the membership after the guard.
        barrier.release('guard:granted');
        const guard = barrier.track(
          runInTransaction(
            other,
            async (tx) => {
              guardPid.resolve(await backendPid(tx.db));
              await lockProtectedWrite(tx, organization.id);
              return (
                await tx.db.organizationMembership.findUniqueOrThrow({
                  where: { id: memberEpisode.id },
                })
              ).status;
            },
            { hooks: barrier.hooks({ afterLock: afterLockAt('organization', 'guard:granted') }) },
          ),
        );
        pending.push(guard);

        const governanceBackend = await governancePid.promise;
        const guardBackend = await guardPid.promise;
        await waitUntilBlocked(observer, guardBackend, governanceBackend);
        expect(await ungrantedLocks(observer, guardBackend)).toContainEqual({
          locktype: 'transactionid',
          relation: null,
        });
        expect(barrier.hasReached('guard:granted')).toBe(false);
        expect(await episodeStatus(memberEpisode.id)).toBe('ACTIVE');

        barrier.release('governance:before-commit');
        await governance;
        // The authorization check after the guard sees the committed deactivation.
        expect(await guard).toBe('DEACTIVATED');
        expect(await episodeStatus(memberEpisode.id)).toBe('DEACTIVATED');
      } finally {
        barrier.releaseAll();
        await Promise.allSettled(pending);
      }
    },
    TIMEOUT_MS,
  );

  it(
    'two governance transactions on one organization serialize on the organization row alone',
    async () => {
      const { organization, memberEpisode, workspaceA, workspaceB } = await governanceFixture();
      const barrier = new Barrier();
      const firstPid = deferred<number>();
      const secondPid = deferred<number>();
      const pending: Promise<unknown>[] = [];
      try {
        // A cascade over workspace A deactivates the member and pauses.
        const first = barrier.track(
          runInTransaction(
            db,
            async (tx) => {
              firstPid.resolve(await backendPid(tx.db));
              await lockMembershipCascade(tx, organization.id, [workspaceA.id]);
              await tx.db.organizationMembership.update({
                where: { id: memberEpisode.id },
                data: { status: 'DEACTIVATED', deactivatedAt: new Date() },
              });
            },
            { hooks: barrier.hooks({ beforeCommit: 'first:before-commit' }) },
          ),
        );
        pending.push(first);
        await barrier.reached('first:before-commit');

        // An invitation to workspace B: no workspace row in common.
        barrier.release('second:organization-granted');
        const second = barrier.track(
          runInTransaction(
            other,
            async (tx) => {
              secondPid.resolve(await backendPid(tx.db));
              const scope = await lockInvitationScope(tx, organization.id, workspaceB.id);
              expect(scope).toEqual({ organizationFound: true, workspaceIds: [workspaceB.id] });
              return (
                await tx.db.organizationMembership.findUniqueOrThrow({
                  where: { id: memberEpisode.id },
                })
              ).status;
            },
            {
              hooks: barrier.hooks({
                afterLock: afterLockAt('organization', 'second:organization-granted'),
              }),
            },
          ),
        );
        pending.push(second);

        const firstBackend = await firstPid.promise;
        const secondBackend = await secondPid.promise;
        await waitUntilBlocked(observer, secondBackend, firstBackend);
        expect(await ungrantedLocks(observer, secondBackend)).toContainEqual({
          locktype: 'transactionid',
          relation: null,
        });
        expect(barrier.hasReached('second:organization-granted')).toBe(false);
        // Workspace B is free: the only row the two contend for is the organization.
        expect(await canLockRow(observer, 'workspaces', workspaceB.id, 'update')).toBe(true);
        expect(await canLockRow(observer, 'workspaces', workspaceA.id, 'share')).toBe(false);

        barrier.release('first:before-commit');
        await first;
        expect(await second).toBe('DEACTIVATED');
      } finally {
        barrier.releaseAll();
        await Promise.allSettled(pending);
      }
    },
    TIMEOUT_MS,
  );
});

describe('governance lock chains: order', () => {
  it(
    'two transactions locking workspace sets {B, A} and {A, B} do not deadlock, because both sort',
    async () => {
      // In the cascade itself the organization FOR UPDATE already serializes two
      // cascades, so this runs the cascade's declared workspace step without
      // its organization step, to isolate the sort the step relies on.
      const workspaceStep = {
        name: 'membership-cascade (workspace step only)',
        matrixRows: MEMBERSHIP_CASCADE_CHAIN.matrixRows,
        steps: MEMBERSHIP_CASCADE_CHAIN.steps.slice(1),
      };
      const { workspaceA, workspaceB } = await governanceFixture();
      const barrier = new Barrier();
      const blockerPid = deferred<number>();
      const firstPid = deferred<number>();
      const secondPid = deferred<number>();
      const logger = recordingLogger();
      const touch = { data: { description: 'touched' } };
      const pending: Promise<unknown>[] = [];
      try {
        // A blocker holds workspace B, the higher ID, and pauses.
        const blocker = barrier.track(
          runInTransaction(
            third,
            async (tx) => {
              blockerPid.resolve(await backendPid(tx.db));
              await tx.lockRows('workspace', 'workspaces', [workspaceB.id], 'update');
            },
            { hooks: barrier.hooks({ beforeCommit: 'blocker:before-commit' }) },
          ),
        );
        pending.push(blocker);
        await barrier.reached('blocker:before-commit');

        // The first asks for {B, A}: sorted, it takes A, then waits for B.
        const first = barrier.track(
          runInTransaction(
            db,
            async (tx) => {
              firstPid.resolve(await backendPid(tx.db));
              await acquireLockChain(tx, workspaceStep, [[workspaceB.id, workspaceA.id]]);
              await tx.db.workspace.updateMany({
                where: { id: { in: [workspaceA.id, workspaceB.id] } },
                ...touch,
              });
            },
            { logger },
          ),
        );
        pending.push(first);
        const blockerBackend = await blockerPid.promise;
        const firstBackend = await firstPid.promise;
        await waitUntilBlocked(observer, firstBackend, blockerBackend);
        expect(await canLockRow(observer, 'workspaces', workspaceA.id, 'share')).toBe(false);

        // The second asks for {A, B}: it waits for A, holding nothing.
        const second = barrier.track(
          runInTransaction(
            other,
            async (tx) => {
              secondPid.resolve(await backendPid(tx.db));
              await acquireLockChain(tx, workspaceStep, [[workspaceA.id, workspaceB.id]]);
              await tx.db.workspace.updateMany({
                where: { id: { in: [workspaceA.id, workspaceB.id] } },
                ...touch,
              });
            },
            { logger },
          ),
        );
        pending.push(second);
        const secondBackend = await secondPid.promise;
        await waitUntilBlocked(observer, secondBackend, firstBackend);
        expect(await ungrantedLocks(observer, secondBackend)).toContainEqual({
          locktype: 'transactionid',
          relation: null,
        });

        barrier.release('blocker:before-commit');
        await blocker;
        await first;
        await second;
        // No deadlock abort, so no retry was logged; both committed.
        expect(logger.errors).toEqual([]);
        const rows = await observer.workspace.findMany({
          where: { id: { in: [workspaceA.id, workspaceB.id] } },
        });
        expect(rows.map((row) => row.description)).toEqual(['touched', 'touched']);
      } finally {
        barrier.releaseAll();
        await Promise.allSettled(pending);
      }
    },
    TIMEOUT_MS,
  );

  it(
    'never locks a workspace of another organization, so that organization is not blocked',
    async () => {
      const own = await governanceFixture();
      const foreign = await governanceFixture();
      // A cascade, then a settings change, in one organization are given the
      // other organization's workspace; each pauses before COMMIT while the
      // observer probes the rows. One at a time: both take the own organization.
      const scenarios = [
        {
          name: 'cascade',
          lock: (tx: Transaction) =>
            lockMembershipCascade(tx, own.organization.id, [
              foreign.workspaceA.id,
              own.workspaceA.id,
            ]),
          locked: [own.workspaceA.id],
        },
        {
          name: 'settings',
          lock: (tx: Transaction) =>
            lockWorkspaceSettings(tx, own.organization.id, foreign.workspaceB.id),
          locked: [],
        },
      ];
      for (const scenario of scenarios) {
        const barrier = new Barrier();
        const pending: Promise<unknown>[] = [];
        try {
          const run = barrier.track(
            runInTransaction(db, scenario.lock, {
              hooks: barrier.hooks({ beforeCommit: `${scenario.name}:before-commit` }),
            }),
          );
          pending.push(run);
          await barrier.reached(`${scenario.name}:before-commit`);

          // The foreign rows stay free for any mode; an own workspace is held.
          for (const workspace of [foreign.workspaceA, foreign.workspaceB]) {
            expect(await canLockRow(observer, 'workspaces', workspace.id, 'update')).toBe(true);
          }
          for (const id of scenario.locked) {
            expect(await canLockRow(observer, 'workspaces', id, 'share')).toBe(false);
          }

          barrier.release(`${scenario.name}:before-commit`);
          expect(await run).toEqual({ organizationFound: true, workspaceIds: scenario.locked });
        } finally {
          barrier.releaseAll();
          await Promise.allSettled(pending);
        }
      }
    },
    TIMEOUT_MS,
  );

  it('rejects a non-UUID workspace ID before any SQL, with the lockRows error', async () => {
    const { organization } = await governanceFixture();
    const requested: string[] = [];
    const attempt = runInTransaction(
      db,
      (tx) => lockMembershipCascade(tx, organization.id, ['not-a-uuid']),
      {
        hooks: {
          beforeLock: (_tx, request) => {
            requested.push(request.level);
          },
        },
      },
    );

    // A TypeError, not PostgreSQL's 22P02: the membership read never ran.
    await expect(attempt).rejects.toBeInstanceOf(TypeError);
    await expect(attempt).rejects.toThrow('lockRows accepts UUIDs only');
    expect(requested).toEqual([]);
  });

  it('rejects an organization lock requested after a workspace lock, before any SQL', async () => {
    const { organization, workspaceA } = await governanceFixture();
    const requested: string[] = [];
    const attempt = runInTransaction(
      db,
      async (tx) => {
        await lockWorkspaceSettings(tx, organization.id, workspaceA.id);
        await tx.db.workspace.update({ where: { id: workspaceA.id }, data: { name: 'Renamed' } });
        // A second chain in the same transaction starts at the organization again.
        await lockProtectedWrite(tx, organization.id);
      },
      {
        hooks: {
          beforeLock: (_tx, request) => {
            requested.push(`${request.level}:${request.mode}`);
          },
        },
      },
    );

    await expect(attempt).rejects.toThrow(LockOrderError);
    await expect(attempt).rejects.toThrow(/organization requested after workspace/);
    // The rejected request never reached the database.
    expect(requested).toEqual(['organization:share', 'workspace:update']);
    // Rolled back: the rename is not committed.
    const stored = await observer.workspace.findUniqueOrThrow({ where: { id: workspaceA.id } });
    expect(stored.name).toBe(workspaceA.name);
  });
});
