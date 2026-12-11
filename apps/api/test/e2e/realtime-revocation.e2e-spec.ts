// Revocation (System Design §4.8.3, §8.2) on real PostgreSQL and real Socket.IO
// clients: a membership change takes the affected person's sockets out of the rooms they may no
// longer read, before the answer is sent, and the signals of the governance paths reach the
// rooms that stay. "Nothing arrived" is shown by a marker through the socket's own room, never by
// a sleep; the race of a subscribe against a removal holds the join with a gate in the test.
import type { InvalidateSignal, RealtimeScope, SubscriptionRevoked } from '@workaholyx/contracts';
import { invalidateSignalSchema } from '@workaholyx/contracts';
import type { Socket } from 'socket.io-client';
import { PrismaService } from '../../src/common/database/prisma.service';
import { RealtimeRevocation } from '../../src/modules/realtime/revocation';
import {
  insertBoard,
  insertCard,
  insertOrganizationMembership,
  insertWorkspaceMembership,
} from '../support/fixtures';
import {
  actorIn,
  appGet,
  as,
  expectError,
  fakeEmail,
  fixtureClient,
  logged,
  logMark,
  ownedOrganization,
  ownedWorkspace,
  recordSecret,
  setupGovernanceApp,
  uniqueBoardName,
  uniqueWorkspaceName,
  workspaceActorIn,
} from '../support/governance-app';
import { ask, closeSockets, connectSocket, deliveredTo, realtime } from '../support/sockets';

jest.setTimeout(60_000);

setupGovernanceApp();
afterEach(() => {
  closeSockets();
  jest.restoreAllMocks();
});

async function scene() {
  const base = await ownedWorkspace();
  const boardId = await insertBoard(fixtureClient(), {
    workspaceId: base.workspaceId,
    createdByUserId: base.owner.userId,
    name: uniqueBoardName(),
  });
  const { cardId } = await insertCard(fixtureClient(), {
    boardId,
    workspaceId: base.workspaceId,
    createdByUserId: base.owner.userId,
    assigneeUserId: base.owner.userId,
    title: recordSecret('Revocation card'),
  });
  const member = await workspaceActorIn(base.workspaceId, base.organizationId, 'workspace member');
  if (member.workspaceEpisodeId === null || member.episodeId === null) {
    throw new Error('The member has no episode.');
  }
  return {
    ...base,
    boardId,
    cardId,
    member,
    memberEpisodeId: member.workspaceEpisodeId,
    memberOrganizationEpisodeId: member.episodeId,
  };
}
type Scene = Awaited<ReturnType<typeof scene>>;

const roomsOf = (s: Scene): Record<RealtimeScope, string> => ({
  organization: s.organizationId,
  workspace: s.workspaceId,
  board: s.boardId,
  card: s.cardId,
});
const nameOf = (scope: RealtimeScope, id: string): string => `${scope}:${id}`;
const allRooms = (s: Scene): string[] =>
  Object.entries(roomsOf(s)).map(([scope, id]) => nameOf(scope as RealtimeScope, id));

interface Watched {
  readonly socket: Socket;
  readonly userId: string;
  readonly revoked: SubscriptionRevoked[];
  readonly signals: InvalidateSignal[];
}

/** A connected socket that subscribed to the scene's four rooms and records what it is sent. */
async function watch(
  who: { token: string; userId: string },
  s: Scene,
  scopes: readonly RealtimeScope[] = ['organization', 'workspace', 'board', 'card'],
): Promise<Watched> {
  const socket = await connectSocket({ token: who.token });
  const revoked: SubscriptionRevoked[] = [];
  const signals: InvalidateSignal[] = [];
  socket.on('subscription.revoked', (event: SubscriptionRevoked) => revoked.push(event));
  socket.on('invalidate', (signal: InvalidateSignal) => signals.push(signal));
  const ids = roomsOf(s);
  for (const scope of scopes) {
    expect(await ask(socket, 'subscribe', { scope, id: ids[scope] })).toEqual({ ok: true });
  }
  return { socket, userId: who.userId, revoked, signals };
}

/** Everything sent to the socket before this call has arrived when it returns. */
async function flush(watched: Watched): Promise<void> {
  await deliveredTo(watched.socket, watched.userId, []);
  for (const signal of watched.signals) invalidateSignalSchema.parse(signal);
}

const revokedRooms = (watched: Watched): string[] =>
  watched.revoked.map(({ scope, id }) => nameOf(scope, id)).sort();

describe('a membership change at organization scope', () => {
  const act: Record<string, (s: Scene) => Promise<unknown>> = {
    remove: (s) =>
      as(s.organizationOwner.token)
        .post(`/organizations/${s.organizationId}/members/${s.memberOrganizationEpisodeId}/remove`)
        .expect(200),
    deactivate: (s) =>
      as(s.organizationOwner.token)
        .post(
          `/organizations/${s.organizationId}/members/${s.memberOrganizationEpisodeId}/deactivate`,
        )
        .expect(200),
    leave: (s) => as(s.member.token).post(`/organizations/${s.organizationId}/leave`).expect(204),
  };

  it.each(Object.keys(act))(
    'takes the sockets out of every room of the organization on %s, and keeps the others',
    async (command) => {
      const s = await scene();
      const elsewhere = await ownedOrganization();
      await insertOrganizationMembership(fixtureClient(), {
        organizationId: elsewhere.organization.id,
        userId: s.member.userId,
        role: 'MEMBER',
      });
      const member = await watch(s.member, s);
      expect(
        await ask(member.socket, 'subscribe', {
          scope: 'organization',
          id: elsewhere.organization.id,
        }),
      ).toEqual({ ok: true });

      await act[command]?.(s);
      await flush(member);

      expect(revokedRooms(member)).toEqual(allRooms(s).sort());
      const stays = nameOf('organization', elsewhere.organization.id);
      expect(await deliveredTo(member.socket, member.userId, [...allRooms(s), stays])).toEqual([
        stays,
      ]);
    },
  );

  it('does not join the rooms again on reactivation: a new subscribe is needed', async () => {
    const s = await scene();
    const member = await watch(s.member, s);
    const path = `/organizations/${s.organizationId}/members/${s.memberOrganizationEpisodeId}`;
    await as(s.organizationOwner.token).post(`${path}/deactivate`).expect(200);
    await as(s.organizationOwner.token).post(`${path}/reactivate`).expect(200);
    await flush(member);

    expect(revokedRooms(member)).toEqual(allRooms(s).sort());
    expect(await deliveredTo(member.socket, member.userId, allRooms(s))).toEqual([]);
    expect(
      await ask(member.socket, 'subscribe', { scope: 'workspace', id: s.workspaceId }),
    ).toEqual({ ok: true });
    expect(
      await deliveredTo(member.socket, member.userId, [nameOf('workspace', s.workspaceId)]),
    ).toEqual([nameOf('workspace', s.workspaceId)]);
  });
});

describe('a membership change at workspace scope', () => {
  const act: Record<string, (s: Scene) => Promise<unknown>> = {
    remove: (s) =>
      as(s.owner.token)
        .post(`/workspaces/${s.workspaceId}/members/${s.memberEpisodeId}/remove`)
        .expect(200),
    deactivate: (s) =>
      as(s.owner.token)
        .post(`/workspaces/${s.workspaceId}/members/${s.memberEpisodeId}/deactivate`)
        .expect(200),
    leave: (s) => as(s.member.token).post(`/workspaces/${s.workspaceId}/leave`).expect(204),
  };

  it.each(Object.keys(act))(
    'takes the sockets out of the workspace, board and card rooms on %s and keeps the organization room',
    async (command) => {
      const s = await scene();
      const member = await watch(s.member, s);

      await act[command]?.(s);
      await flush(member);

      const left = [
        nameOf('workspace', s.workspaceId),
        nameOf('board', s.boardId),
        nameOf('card', s.cardId),
      ].sort();
      expect(revokedRooms(member)).toEqual(left);
      expect(await deliveredTo(member.socket, member.userId, allRooms(s))).toEqual([
        nameOf('organization', s.organizationId),
      ]);
    },
  );

  it('keeps the workspace rooms of an Organization Owner removed from the workspace (FR-10)', async () => {
    const s = await scene();
    const second = await actorIn(s.organizationId, 'owner');
    const episodeId = await insertWorkspaceMembership(fixtureClient(), {
      workspaceId: s.workspaceId,
      organizationId: s.organizationId,
      userId: second.userId,
      organizationMembershipId: second.episodeId ?? undefined,
      role: 'MEMBER',
    });
    const watched = await watch(second, s);

    await as(s.owner.token)
      .post(`/workspaces/${s.workspaceId}/members/${episodeId}/remove`)
      .expect(200);
    await flush(watched);

    expect(watched.revoked).toEqual([]);
    expect(await deliveredTo(watched.socket, watched.userId, allRooms(s))).toEqual(allRooms(s));
  });

  it('sends the person nothing of the scope after their own removal, not even its signal', async () => {
    const s = await scene();
    const member = await watch(s.member, s, ['organization', 'workspace']);
    const bystander = await watch(s.owner, s, ['workspace']);

    await as(s.owner.token)
      .post(`/workspaces/${s.workspaceId}/members/${s.memberEpisodeId}/remove`)
      .expect(200);
    await as(s.owner.token)
      .patch(`/workspaces/${s.workspaceId}`)
      .send({ name: uniqueWorkspaceName() })
      .expect(200);
    await flush(member);
    await flush(bystander);

    expect(member.signals).toEqual([]);
    // The room that stays hears of the removal and of the rename.
    expect(bystander.signals).toEqual([
      { scope: 'workspace', id: s.workspaceId, boardRevision: null },
      { scope: 'workspace', id: s.workspaceId, boardRevision: null },
    ]);
  });
});

describe('the signals of the governance paths', () => {
  it('tells the organization and each workspace of the person when an organization episode changes', async () => {
    const s = await scene();
    const bystander = await watch(s.owner, s, ['organization', 'workspace']);

    await as(s.organizationOwner.token)
      .post(
        `/organizations/${s.organizationId}/members/${s.memberOrganizationEpisodeId}/deactivate`,
      )
      .expect(200);
    await flush(bystander);

    expect(bystander.signals).toHaveLength(2);
    expect(bystander.signals).toEqual(
      expect.arrayContaining([
        { scope: 'organization', id: s.organizationId, boardRevision: null },
        { scope: 'workspace', id: s.workspaceId, boardRevision: null },
      ]),
    );
  });

  it('signals an invitation only when it changed the list, and a no-op update never', async () => {
    const s = await scene();
    const bystander = await watch(s.organizationOwner, s, ['organization']);
    const email = fakeEmail();
    const invite = () =>
      as(s.organizationOwner.token)
        .post(`/organizations/${s.organizationId}/invitations`)
        .send({ email, role: 'MEMBER' });
    expect((await invite()).status).toBe(201);
    // The same pending invitation comes back as it is: nothing changed.
    expect((await invite()).status).toBe(200);
    await as(s.organizationOwner.token)
      .patch(`/organizations/${s.organizationId}`)
      .send({ name: recordSecret(`Renamed ${email}`) })
      .expect(200);
    await flush(bystander);

    expect(bystander.signals).toEqual([
      { scope: 'organization', id: s.organizationId, boardRevision: null },
      { scope: 'organization', id: s.organizationId, boardRevision: null },
    ]);
  });

  it('signals a workspace update only when a value changed', async () => {
    const s = await scene();
    const bystander = await watch(s.owner, s, ['workspace']);
    const current = (await as(s.owner.token).get(`/workspaces/${s.workspaceId}`)).body as {
      data: { name: string };
    };
    await as(s.owner.token)
      .patch(`/workspaces/${s.workspaceId}`)
      .send({ name: current.data.name })
      .expect(200);
    await flush(bystander);
    expect(bystander.signals).toEqual([]);

    await as(s.owner.token)
      .patch(`/workspaces/${s.workspaceId}`)
      .send({ name: uniqueWorkspaceName() })
      .expect(200);
    await flush(bystander);
    expect(bystander.signals).toEqual([
      { scope: 'workspace', id: s.workspaceId, boardRevision: null },
    ]);
  });

  it('sends no signal for a request that is refused', async () => {
    const s = await scene();
    const bystander = await watch(s.owner, s, ['workspace']);
    expectError(
      await as(s.member.token)
        .post(`/workspaces/${s.workspaceId}/members/${s.memberEpisodeId}/remove`)
        .send(),
      'FORBIDDEN',
      403,
    );
    await flush(bystander);
    expect(bystander.signals).toEqual([]);
  });
});

describe('a subscribe against a revocation', () => {
  /** Holds the join of `room` on the server's socket until the returned function is called. */
  function holdJoin(socket: Socket, room: string) {
    const server = realtime().server.sockets.sockets.get(socket.id ?? '');
    if (server === undefined) throw new Error('The server holds no socket for the client.');
    const reached = Promise.withResolvers<undefined>();
    const gate = Promise.withResolvers<undefined>();
    const join = server.join.bind(server);
    server.join = (target: string | string[]) => {
      if (target !== room) return join(target);
      reached.resolve(undefined);
      return gate.promise.then(() => join(target));
    };
    return {
      reached: reached.promise,
      release: () => {
        gate.resolve(undefined);
      },
    };
  }

  it('ends with the socket out of the room when the removal commits between the check and the join', async () => {
    const s = await scene();
    const member = await watch(s.member, s, []);
    const room = nameOf('workspace', s.workspaceId);
    const held = holdJoin(member.socket, room);

    const pending = ask(member.socket, 'subscribe', { scope: 'workspace', id: s.workspaceId });
    await held.reached; // the check passed: the person was still a member
    await as(s.owner.token)
      .post(`/workspaces/${s.workspaceId}/members/${s.memberEpisodeId}/remove`)
      .expect(200); // the revocation ran, and the socket was in no room yet
    held.release();

    expect(await pending).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(await deliveredTo(member.socket, member.userId, [room])).toEqual([]);
  });

  it('leaves the room and answers INTERNAL_ERROR when the second check cannot be read', async () => {
    const s = await scene();
    const member = await watch(s.member, s, []);
    const room = nameOf('workspace', s.workspaceId);
    const held = holdJoin(member.socket, room);

    const pending = ask(member.socket, 'subscribe', { scope: 'workspace', id: s.workspaceId });
    await held.reached;
    await appGet(RealtimeRevocation).revoke(member.userId); // moves the counter, nothing changed
    jest.spyOn(appGet(PrismaService), '$queryRaw').mockRejectedValueOnce(new Error('unreadable'));
    held.release();

    expect(await pending).toEqual({ ok: false, code: 'INTERNAL_ERROR' });
    expect(await deliveredTo(member.socket, member.userId, [room])).toEqual([]);
  });
});

describe('a revocation that cannot read the database', () => {
  it('keeps the rooms, writes one line and does not throw; the periodic check repairs it', async () => {
    const s = await scene();
    const member = await watch(s.member, s, ['workspace']);
    const mark = logMark();
    jest.spyOn(appGet(PrismaService), '$queryRaw').mockRejectedValueOnce(new Error('unreadable'));

    await expect(appGet(RealtimeRevocation).revoke(member.userId)).resolves.toBeUndefined();
    await flush(member);

    expect(member.revoked).toEqual([]);
    expect(logged('realtime.reauthorization_failed', mark)).toHaveLength(1);
    expect(logged('realtime.reauthorization_failed', mark)[0]).toMatchObject({
      source: 'revocation',
    });
    expect(
      await deliveredTo(member.socket, member.userId, [nameOf('workspace', s.workspaceId)]),
    ).toEqual([nameOf('workspace', s.workspaceId)]);
  });
});
