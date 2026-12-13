// The release of a case's handler (FR-37, System Design §4.8.3 "Membership removal, ..."), on real
// PostgreSQL: when the handler leaves, is removed or is deactivated, at either scope and through the
// organization's cascade, their open cases are released in the governance transaction itself, and
// another owner can claim at once (V-06, AC-24). A reactivated person is not restored.
import type { Response } from 'supertest';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { waitUntilBlocked } from '../support/barrier';
import {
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
  workspaceIn,
} from '../support/governance-app';
import {
  insertBoard,
  insertCard,
  insertDisputeCase,
  insertWorkspaceMembership,
} from '../support/fixtures';

jest.setTimeout(30_000);

setupGovernanceApp();

interface Actor {
  readonly token: string;
  readonly userId: string;
}

interface Scene {
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly otherWorkspaceId: string;
  /** The Organization Owner, who has no workspace episode. */
  readonly organizationOwner: Actor;
  /** A Workspace Owner of the workspace, who is not the handler. */
  readonly owner: WorkspaceActor;
  /** The handler: an owner of both workspaces. */
  readonly handler: WorkspaceActor;
  /** Their open cases: in the workspace, in the other workspace, and a closed one. */
  readonly inWorkspace: string;
  readonly inOther: string;
  readonly closed: string;
  /** An open case of the workspace that another owner handles. */
  readonly ofOwner: string;
}

async function caseIn(
  workspaceId: string,
  boardId: string,
  createdByUserId: string,
  overrides: { handler: string; status?: 'OPEN' | 'CLOSED' },
): Promise<string> {
  const { cardId } = await insertCard(fixtureClient(), {
    boardId,
    workspaceId,
    createdByUserId,
    title: recordSecret(`Card ${uuidv7()}`),
  });
  const { caseId } = await insertDisputeCase(fixtureClient(), {
    cardId,
    handlerUserId: overrides.handler,
    status: overrides.status ?? 'OPEN',
    closedAt: overrides.status === 'CLOSED' ? new Date() : null,
  });
  return caseId;
}

/**
 * A workspace with two owners and a handler who is also an owner of a second workspace of the
 * organization, each with open cases. `onlyOwner` makes the handler the only owner of the first.
 */
async function scene(options: { onlyOwner?: boolean } = {}): Promise<Scene> {
  const { organizationId, workspaceId, owner, organizationOwner } = await ownedWorkspace();
  const handler = options.onlyOwner
    ? owner
    : await workspaceActorIn(workspaceId, organizationId, 'workspace owner');
  if (handler.episodeId === null) throw new Error('The handler has no organization episode.');
  const otherWorkspaceId = await workspaceIn(organizationId, organizationOwner.userId);
  await insertWorkspaceMembership(fixtureClient(), {
    workspaceId: otherWorkspaceId,
    organizationId,
    userId: handler.userId,
    organizationMembershipId: handler.episodeId,
    role: 'OWNER',
    status: 'ACTIVE',
  });
  // The handler is not the last owner of the second workspace, so removing them is allowed.
  await workspaceActorIn(otherWorkspaceId, organizationId, 'workspace owner');
  const board = (id: string) =>
    insertBoard(fixtureClient(), {
      workspaceId: id,
      createdByUserId: owner.userId,
      name: uniqueBoardName(),
    });
  const boardId = await board(workspaceId);
  const otherBoardId = await board(otherWorkspaceId);
  return {
    organizationId,
    workspaceId,
    otherWorkspaceId,
    organizationOwner,
    owner,
    handler,
    inWorkspace: await caseIn(workspaceId, boardId, owner.userId, { handler: handler.userId }),
    inOther: await caseIn(otherWorkspaceId, otherBoardId, owner.userId, {
      handler: handler.userId,
    }),
    closed: await caseIn(workspaceId, boardId, owner.userId, {
      handler: handler.userId,
      status: 'CLOSED',
    }),
    ofOwner: await caseIn(workspaceId, boardId, owner.userId, { handler: owner.userId }),
  };
}

interface CaseRow {
  readonly handler: string | null;
  readonly revision: number;
}

async function caseRow(caseId: string): Promise<CaseRow> {
  const [row] = await testDb().prisma.$queryRaw<CaseRow[]>`
    SELECT handler_user_id AS handler, case_revision::integer AS revision
      FROM dispute_cases WHERE id = ${caseId}::uuid`;
  if (row === undefined) throw new Error('No such case.');
  return row;
}

interface EventRow {
  readonly type: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly actor: string | null;
  readonly reason: string | null;
}

async function eventsOf(caseId: string): Promise<EventRow[]> {
  return testDb().prisma.$queryRaw<EventRow[]>`
    SELECT event_type::text AS type, from_user_id AS "from", to_user_id AS "to",
           actor_user_id AS actor, release_reason::text AS reason
      FROM dispute_handler_events WHERE case_id = ${caseId}::uuid ORDER BY occurred_at, id`;
}

/** What a released case looks like: no handler, one revision more, one event of the system. */
async function expectReleased(caseId: string, handler: string, reason: string): Promise<void> {
  expect(await caseRow(caseId)).toEqual({ handler: null, revision: 1 });
  expect(await eventsOf(caseId)).toEqual([
    { type: 'RELEASED', from: handler, to: null, actor: null, reason },
  ]);
}

async function expectUntouched(caseId: string, handler: string): Promise<void> {
  expect(await caseRow(caseId)).toEqual({ handler, revision: 0 });
  expect(await eventsOf(caseId)).toEqual([]);
}

const claim = (actor: Actor, caseId: string): Promise<Response> =>
  as(actor.token)
    .post(`/cases/${caseId}/claim`)
    .send({ operationId: uuidv7() })
    .then((response) => response);

const organizationCommand = (
  actor: Actor,
  scene: Scene,
  command: 'remove' | 'deactivate' | 'reactivate',
): Promise<Response> =>
  as(actor.token)
    .post(
      `/organizations/${scene.organizationId}/members/${String(scene.handler.episodeId)}/${command}`,
    )
    .then((response) => response);

const workspaceCommand = (
  actor: Actor,
  scene: Scene,
  command: 'remove' | 'deactivate' | 'reactivate',
): Promise<Response> =>
  as(actor.token)
    .post(
      `/workspaces/${scene.workspaceId}/members/${String(scene.handler.workspaceEpisodeId)}/${command}`,
    )
    .then((response) => response);

// ---------------------------------------------------------------------------------------------

describe('a handler who is removed, deactivated or leaves is released in the same transaction (FR-37)', () => {
  describe('at the organization', () => {
    it.each([
      ['removed', 'remove', 'HANDLER_REMOVED'],
      ['deactivated', 'deactivate', 'HANDLER_DEACTIVATED'],
    ] as const)('releases every open case of a member who is %s', async (_, command, reason) => {
      const s = await scene();
      expect((await organizationCommand(s.organizationOwner, s, command)).status).toBe(200);
      await expectReleased(s.inWorkspace, s.handler.userId, reason);
      await expectReleased(s.inOther, s.handler.userId, reason);
      await expectUntouched(s.closed, s.handler.userId);
      await expectUntouched(s.ofOwner, s.owner.userId);
    });

    it('releases the open cases of a member who leaves', async () => {
      const s = await scene();
      const response = await as(s.handler.token).post(`/organizations/${s.organizationId}/leave`);
      expect(response.status).toBe(204);
      await expectReleased(s.inWorkspace, s.handler.userId, 'HANDLER_LEFT');
      await expectReleased(s.inOther, s.handler.userId, 'HANDLER_LEFT');
      await expectUntouched(s.closed, s.handler.userId);
      await expectUntouched(s.ofOwner, s.owner.userId);
    });
  });

  describe('at a workspace', () => {
    it.each([
      ['removed', 'remove', 'HANDLER_REMOVED'],
      ['deactivated', 'deactivate', 'HANDLER_DEACTIVATED'],
    ] as const)(
      'releases the open cases of that workspace for an owner who is %s, and no other',
      async (_, command, reason) => {
        const s = await scene();
        expect((await workspaceCommand(s.owner, s, command)).status).toBe(200);
        await expectReleased(s.inWorkspace, s.handler.userId, reason);
        await expectUntouched(s.inOther, s.handler.userId);
        await expectUntouched(s.closed, s.handler.userId);
        await expectUntouched(s.ofOwner, s.owner.userId);
      },
    );

    it('releases the open cases of that workspace for an owner who leaves it, and no other', async () => {
      const s = await scene();
      const response = await as(s.handler.token).post(`/workspaces/${s.workspaceId}/leave`);
      expect(response.status).toBe(204);
      await expectReleased(s.inWorkspace, s.handler.userId, 'HANDLER_LEFT');
      await expectUntouched(s.inOther, s.handler.userId);
      await expectUntouched(s.closed, s.handler.userId);
    });
  });

  it('lets another owner claim a released case at once', async () => {
    const s = await scene();
    expect((await workspaceCommand(s.owner, s, 'remove')).status).toBe(200);
    const response = await claim(s.owner, s.inWorkspace);
    expect(response.status).toBe(200);
    expect(await caseRow(s.inWorkspace)).toEqual({ handler: s.owner.userId, revision: 2 });
  });

  it.each([
    ['organization', 'deactivate'],
    ['workspace', 'deactivate'],
  ] as const)(
    'does not restore a handler who is reactivated at the %s: the case stays unclaimed',
    async (level, command) => {
      const s = await scene();
      const run = level === 'organization' ? organizationCommand : workspaceCommand;
      const actor = level === 'organization' ? s.organizationOwner : s.owner;
      expect((await run(actor, s, command)).status).toBe(200);
      expect((await run(actor, s, 'reactivate')).status).toBe(200);
      expect(await caseRow(s.inWorkspace)).toEqual({ handler: null, revision: 1 });
      // They are an ordinary owner again and may claim it like any other.
      expect((await claim(s.handler, s.inWorkspace)).status).toBe(200);
      expect(await caseRow(s.inWorkspace)).toEqual({ handler: s.handler.userId, revision: 2 });
    },
  );
});

describe('the release belongs to the transaction of the governance command', () => {
  it('releases nothing when the command is refused (LAST_OWNER)', async () => {
    const s = await scene({ onlyOwner: true });
    expectError(await workspaceCommand(s.organizationOwner, s, 'remove'), 'LAST_OWNER', 409);
    await expectUntouched(s.inWorkspace, s.handler.userId);
  });

  it('waits for a transfer in flight, so the case never stays with the person who left', async () => {
    const s = await scene();
    const barrier = useBarrier();
    const held = barrier.checkpoint('transfer before COMMIT', 'beforeCommit', {
      label: 'case.transfer',
    });
    // The handler of the case hands it to the owner who is about to be removed.
    const transfer = as(s.owner.token)
      .post(`/cases/${s.ofOwner}/transfer`)
      .send({ operationId: uuidv7(), toUserId: s.handler.userId })
      .then((response) => response);
    await held.reached;
    const removal = workspaceCommand(s.owner, s, 'remove');
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.waitEventType).toBe('Lock');
    held.release();

    expect((await transfer).status).toBe(200);
    expect((await removal).status).toBe(200);
    expect(await caseRow(s.ofOwner)).toEqual({ handler: null, revision: 2 });
    expect((await eventsOf(s.ofOwner)).map((event) => event.type)).toEqual([
      'TRANSFERRED',
      'RELEASED',
    ]);
  });
});
