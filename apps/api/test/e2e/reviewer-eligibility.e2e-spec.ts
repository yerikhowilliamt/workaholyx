// Reviewer eligibility through HTTP on real PostgreSQL:
// `POST /workspaces/:workspaceId/members/:membershipId/grant-reviewer` and `.../revoke-reviewer`.
// Only an effective Workspace Owner changes it, the owner's own episode included, never an
// Organization Owner through organization ownership alone (FR-12, FR-41, AC-36). A grant needs an
// episode ACTIVE at both levels; a revocation does not, and leaves the membership and the review
// policy as they are, also for the last eligible reviewer (AC-30). Both take the organization row
// FOR SHARE, the workspace row FOR UPDATE, then the episode FOR UPDATE (System Design §4.8.3),
// and write one REVIEWER_GRANTED or REVIEWER_REVOKED event per change.
import {
  paginatedEnvelopeSchema,
  successEnvelopeSchema,
  type WorkspaceMember,
  workspaceMemberSchema,
} from '@workaholyx/contracts';
import type { Response } from 'supertest';
import type { LockEvent } from '../../src/common/database/transaction';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { waitUntilBlocked } from '../support/barrier';
import { insertOrganizationMembership, insertWorkspaceMembership } from '../support/fixtures';
import {
  accept,
  account,
  activeWorkspace,
  api,
  as,
  createdWorkspace,
  expectAcceptance,
  expectError,
  expectFields,
  expectInvitation,
  expectLimited,
  expectNoSecretLogged,
  expectWorkspace,
  expectWorkspaceMember,
  fixtureClient,
  INFO,
  lockWaiterPid,
  logged,
  logMark,
  openClient,
  organizationSnapshot,
  ownedOrganization,
  setupGovernanceApp,
  testDb,
  tokenOfInvitation,
  useTransactionHooks,
  verifiedAccount,
  WARN,
  WORKSPACE_ACTOR_STATES,
  type WorkspaceActor,
  type WorkspaceActorState,
  workspaceActorIn,
  workspaceEpisodesOf,
  workspaceEventsOf,
  workspaceIn,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

const memberEnvelope = successEnvelopeSchema(workspaceMemberSchema);
const pageOfMembers = paginatedEnvelopeSchema(workspaceMemberSchema);

/** Every field of a command's log line: IDs and an outcome, nothing a user typed. */
const LOG_FIELDS = [
  'event',
  'level',
  'membershipId',
  'msg',
  'organizationId',
  'outcome',
  'pid',
  'requestId',
  'service',
  'time',
  'userId',
  'workspaceId',
].sort();

type Command = 'grant-reviewer' | 'revoke-reviewer';

const send = (token: string, workspaceId: string, membershipId: string, command: Command) =>
  as(token).post(`/workspaces/${workspaceId}/members/${membershipId}/${command}`);

const grant = (token: string, workspaceId: string, membershipId: string) =>
  send(token, workspaceId, membershipId, 'grant-reviewer');

const revoke = (token: string, workspaceId: string, membershipId: string) =>
  send(token, workspaceId, membershipId, 'revoke-reviewer');

/** The member of a 200 answer, after checking the envelope against the contract. */
function expectMember(response: Response): WorkspaceMember {
  expect(response.status).toBe(200);
  const body = memberEnvelope.parse(response.body);
  expect(body).toMatchObject({ errors: null, code: 'OK', status: 200 });
  return body.data;
}

function episodeOf(actor: WorkspaceActor): string {
  if (actor.workspaceEpisodeId === null) throw new Error('The actor has no workspace episode.');
  return actor.workspaceEpisodeId;
}

/** The stored flag of a workspace episode. */
async function eligible(membershipId: string): Promise<boolean> {
  const { rows } = await fixtureClient().query<{ reviewer_eligible: boolean }>(
    'SELECT reviewer_eligible FROM workspace_memberships WHERE id = $1',
    [membershipId],
  );
  if (rows[0] === undefined) throw new Error('No such episode.');
  return rows[0].reviewer_eligible;
}

/** Sets the flag directly, for a test about another rule. */
async function setEligible(membershipId: string, value: boolean): Promise<void> {
  await fixtureClient().query(
    'UPDATE workspace_memberships SET reviewer_eligible = $1 WHERE id = $2',
    [value, membershipId],
  );
}

/** Every workspace episode of the user but `exceptId`, each with its events, as stored. */
async function otherEpisodes(userId: string, exceptId: string): Promise<unknown[]> {
  const { rows } = await fixtureClient().query<{ row: unknown }>(
    `SELECT jsonb_build_object(
              'episode', to_jsonb(m),
              'events', (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM membership_events e
                          WHERE e.workspace_membership_id = m.id)) AS row
       FROM workspace_memberships m
      WHERE m.user_id = $1 AND m.id <> $2
      ORDER BY m.id`,
    [userId, exceptId],
  );
  return rows.map((row) => row.row);
}

/**
 * Runs `start` while a test transaction holds `lock`, shows the request waiting on a lock, then
 * commits the holder and returns the answer with the holder's clock just before its commit.
 */
async function whileHeld(
  lock: (holder: Awaited<ReturnType<typeof openClient>>) => Promise<unknown>,
  start: () => Promise<Response>,
): Promise<{ response: Response; released: string }> {
  const holder = await openClient();
  try {
    await holder.query('BEGIN');
    await lock(holder);
    const write = start();
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.waitEventType).toBe('Lock');
    const { rows } = await holder.query<{ at: string }>('SELECT clock_timestamp()::text AS at');
    await holder.query('COMMIT');
    return { response: await write, released: rows[0]?.at ?? '' };
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
  }
}

interface OwnedWorkspace {
  readonly organizationId: string;
  readonly workspaceId: string;
  /** The organization's owner, who holds no workspace episode. */
  readonly organizationOwnerToken: string;
  /** An effective Workspace Owner, inserted as a fixture. */
  readonly owner: WorkspaceActor;
  /** An effective workspace member, not eligible. */
  readonly member: WorkspaceActor;
}

/** An ACTIVE fixture workspace (review required) with an effective owner and member. */
async function ownedWorkspace(): Promise<OwnedWorkspace> {
  const { owner, organization } = await ownedOrganization();
  const workspaceId = await workspaceIn(organization.id, owner.userId);
  return {
    organizationId: organization.id,
    workspaceId,
    organizationOwnerToken: owner.token,
    owner: await workspaceActorIn(workspaceId, organization.id, 'workspace owner'),
    member: await workspaceActorIn(workspaceId, organization.id, 'workspace member'),
  };
}

// Who may change reviewer eligibility (FR-12, FR-41, AC-36): only an effective Workspace Owner.
// No episode that reaches the workspace answers 404; a DEACTIVATED episode, a MEMBER role or
// organization ownership alone 403.
const WRITE: Record<WorkspaceActorState, [number, 'NOT_FOUND' | 'FORBIDDEN' | 'OK']> = {
  none: [404, 'NOT_FOUND'],
  'organization member': [404, 'NOT_FOUND'],
  'deactivated organization member': [404, 'NOT_FOUND'],
  'ended in workspace': [404, 'NOT_FOUND'],
  'deactivated in workspace': [403, 'FORBIDDEN'],
  'deactivated in organization': [403, 'FORBIDDEN'],
  'workspace member': [403, 'FORBIDDEN'],
  'workspace owner': [200, 'OK'],
  'organization owner': [403, 'FORBIDDEN'],
  'other workspace owner': [404, 'NOT_FOUND'],
};

interface Route {
  readonly command: Command;
  readonly event: 'workspace.reviewer_grant' | 'workspace.reviewer_revoke';
  /** The flag the subject has before a successful command, and after it the other one. */
  readonly from: boolean;
  readonly eventType: 'REVIEWER_GRANTED' | 'REVIEWER_REVOKED';
}

const ROUTES: [string, Route][] = [
  [
    'grant-reviewer',
    {
      command: 'grant-reviewer',
      event: 'workspace.reviewer_grant',
      from: false,
      eventType: 'REVIEWER_GRANTED',
    },
  ],
  [
    'revoke-reviewer',
    {
      command: 'revoke-reviewer',
      event: 'workspace.reviewer_revoke',
      from: true,
      eventType: 'REVIEWER_REVOKED',
    },
  ],
];

describe.each(ROUTES)('POST /workspaces/:workspaceId/members/:membershipId/%s', (_name, route) => {
  /** A workspace with a member whose flag is `route.from`, so the command changes it. */
  async function prepared(): Promise<OwnedWorkspace> {
    const workspace = await ownedWorkspace();
    await setEligible(episodeOf(workspace.member), route.from);
    return workspace;
  }

  it.each(WORKSPACE_ACTOR_STATES)(
    'answers a caller who is %s as the matrix says',
    async (state) => {
      const { organizationId, workspaceId, member } = await prepared();
      const caller = await workspaceActorIn(workspaceId, organizationId, state);
      const before = await organizationSnapshot(organizationId);
      const mark = logMark();
      const response = await send(caller.token, workspaceId, episodeOf(member), route.command);
      const [status, code] = WRITE[state];
      const lines = logged(route.event, mark);
      expect(lines.map((line) => Object.keys(line).sort())).toEqual([LOG_FIELDS]);
      const target = { organizationId, workspaceId, membershipId: episodeOf(member) };
      if (code === 'OK') {
        expect(expectMember(response)).toMatchObject({
          id: episodeOf(member),
          reviewerEligible: !route.from,
        });
        expect(await workspaceEventsOf(episodeOf(member))).toEqual([
          { eventType: route.eventType, actorUserId: caller.userId, invitationId: null },
        ]);
        expect(lines[0]).toMatchObject({
          level: INFO,
          outcome: 'OK',
          userId: caller.userId,
          ...target,
        });
        return;
      }
      expectError(response, code, status);
      expect(await organizationSnapshot(organizationId)).toEqual(before);
      expect(lines[0]).toMatchObject({
        level: WARN,
        outcome: code,
        userId: caller.userId,
        ...target,
      });
    },
  );

  it('lets an Organization Owner act only through an effective OWNER episode of the workspace', async () => {
    const { owner, organization } = await ownedOrganization();
    const cases = [
      ['OWNER', 'ACTIVE', 200],
      ['MEMBER', 'ACTIVE', 403],
      ['OWNER', 'DEACTIVATED', 403],
    ] as const;
    for (const [role, status, expected] of cases) {
      const workspaceId = await workspaceIn(organization.id, owner.userId);
      await insertWorkspaceMembership(fixtureClient(), {
        workspaceId,
        organizationId: organization.id,
        userId: owner.userId,
        organizationMembershipId: organization.membership.id,
        role,
        status,
        deactivatedAt: status === 'DEACTIVATED' ? new Date() : null,
      });
      const subject = await workspaceActorIn(workspaceId, organization.id, 'workspace member');
      await setEligible(episodeOf(subject), route.from);
      const response = await send(owner.token, workspaceId, episodeOf(subject), route.command);
      if (expected === 200) expectMember(response);
      else expectError(response, 'FORBIDDEN', 403);
      expect(await eligible(episodeOf(subject))).toBe(expected === 200 ? !route.from : route.from);
    }
  });

  it('answers 403 to the Organization Owner of a pending workspace and 404 to its members', async () => {
    const { owner, organization } = await ownedOrganization();
    const pending = await createdWorkspace(owner.token, organization.id);
    const member = await workspaceActorIn(pending.id, organization.id, 'organization member');
    const before = await organizationSnapshot(organization.id);
    // A pending workspace has no episode to name; the authority is refused first.
    expectError(await send(owner.token, pending.id, uuidv7(), route.command), 'FORBIDDEN', 403);
    expectError(await send(member.token, pending.id, uuidv7(), route.command), 'NOT_FOUND', 404);
    expect(await organizationSnapshot(organization.id)).toEqual(before);
  });

  it('decides the authority before the episode, so a caller without it learns nothing of it', async () => {
    const { organizationId, workspaceId, member } = await prepared();
    const other = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
    for (const membershipId of [episodeOf(member), uuidv7()]) {
      expectError(
        await send(other.token, workspaceId, membershipId, route.command),
        'FORBIDDEN',
        403,
      );
    }
  });

  it('answers 404 for an ENDED episode, an episode of another workspace or organization, and an unknown workspace', async () => {
    const { organizationId, workspaceId, owner } = await prepared();
    const ended = await insertWorkspaceMembership(fixtureClient(), {
      workspaceId,
      organizationId,
      reviewerEligible: route.from,
      status: 'ENDED',
      endReason: 'REMOVED',
      endedAt: new Date(),
    });
    const sibling = await workspaceIn(organizationId, owner.userId);
    const inSibling = await workspaceActorIn(sibling, organizationId, 'workspace member');
    const foreign = await prepared();
    const before = [
      await organizationSnapshot(organizationId),
      await organizationSnapshot(foreign.organizationId),
    ];
    for (const membershipId of [ended, episodeOf(inSibling), episodeOf(foreign.member), uuidv7()]) {
      expectError(
        await send(owner.token, workspaceId, membershipId, route.command),
        'NOT_FOUND',
        404,
      );
    }
    expectError(
      await send(owner.token, uuidv7(), episodeOf(foreign.member), route.command),
      'NOT_FOUND',
      404,
    );
    expect([
      await organizationSnapshot(organizationId),
      await organizationSnapshot(foreign.organizationId),
    ]).toEqual(before);
  });

  it('locks the organization FOR SHARE, the workspace FOR UPDATE, then the episode FOR UPDATE', async () => {
    const { organizationId, workspaceId, owner, member } = await prepared();
    const outsider = (await prepared()).member;
    const locks: LockEvent[] = [];
    useTransactionHooks({
      beforeLock: (event) => {
        if (event.label === route.event) locks.push(event);
      },
    });
    expectMember(await send(owner.token, workspaceId, episodeOf(member), route.command));
    // A refusal of the caller and an episode of another workspace lock no episode at all.
    expectError(
      await send(member.token, workspaceId, episodeOf(member), route.command),
      'FORBIDDEN',
      403,
    );
    expectError(
      await send(owner.token, workspaceId, episodeOf(outsider), route.command),
      'NOT_FOUND',
      404,
    );
    const chain = [
      { level: 'organization', table: 'organizations', ids: [organizationId], mode: 'SHARE' },
      { level: 'workspace', table: 'workspaces', ids: [workspaceId], mode: 'UPDATE' },
    ];
    expect(locks.map(({ level, table, ids, mode }) => ({ level, table, ids, mode }))).toEqual([
      ...chain,
      {
        level: 'entity',
        table: 'workspace_memberships',
        ids: [episodeOf(member)],
        mode: 'UPDATE',
      },
      ...chain,
      ...chain,
    ]);
  });

  it('reads the authority under the lock: waits for a deactivation, then answers 403', async () => {
    const { organizationId, workspaceId, owner, member } = await prepared();
    const holder = await openClient();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [organizationId]);
      await holder.query(
        `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now()
          WHERE id = $1`,
        [episodeOf(owner)],
      );
      // supertest sends a request only once it is awaited or then'd.
      const write = send(owner.token, workspaceId, episodeOf(member), route.command).then(
        (response) => response,
      );
      const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
      expect(wait.waitEventType).toBe('Lock');
      const before = await organizationSnapshot(organizationId);
      await holder.query('COMMIT');
      const after = await organizationSnapshot(organizationId);
      expect(after).not.toEqual(before);
      expectError(await write, 'FORBIDDEN', 403);
      expect(await organizationSnapshot(organizationId)).toEqual(after);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
    expect(await eligible(episodeOf(member))).toBe(route.from);
  });

  it('answers 400 for malformed IDs, 401 without a session and 403 for an unverified email', async () => {
    const { organizationId, workspaceId, owner, member } = await prepared();
    expectFields(await send(owner.token, 'not-an-id', episodeOf(member), route.command), [
      'params.workspaceId',
    ]);
    expectFields(await send(owner.token, workspaceId, 'not-an-id', route.command), [
      'params.membershipId',
    ]);
    expectError(
      await api().post(`/workspaces/${workspaceId}/members/${episodeOf(member)}/${route.command}`),
      'UNAUTHENTICATED',
      401,
    );
    // An effective Workspace Owner but for the address: only the email check refuses.
    const unverified = await account();
    await insertWorkspaceMembership(fixtureClient(), {
      workspaceId,
      organizationId,
      userId: unverified.userId,
      organizationMembershipId: await insertOrganizationMembership(fixtureClient(), {
        organizationId,
        userId: unverified.userId,
      }),
      role: 'OWNER',
    });
    const before = await organizationSnapshot(organizationId);
    expectError(
      await send(unverified.token, workspaceId, episodeOf(member), route.command),
      'EMAIL_NOT_VERIFIED',
      403,
    );
    expect(await organizationSnapshot(organizationId)).toEqual(before);
  });

  it("writes only the named episode, not the same person's episodes elsewhere", async () => {
    const { organizationId, workspaceId, owner, member } = await prepared();
    const sibling = await workspaceIn(organizationId, owner.userId);
    await insertWorkspaceMembership(fixtureClient(), {
      workspaceId: sibling,
      organizationId,
      userId: member.userId,
      organizationMembershipId: member.episodeId ?? undefined,
      reviewerEligible: route.from,
    });
    const other = await ownedOrganization();
    await insertWorkspaceMembership(fixtureClient(), {
      workspaceId: await workspaceIn(other.organization.id, other.owner.userId),
      organizationId: other.organization.id,
      userId: member.userId,
      reviewerEligible: route.from,
    });
    const before = [
      await otherEpisodes(member.userId, episodeOf(member)),
      await otherEpisodes(owner.userId, episodeOf(member)),
    ];
    expect(before[0]).toHaveLength(2);

    expectMember(await send(owner.token, workspaceId, episodeOf(member), route.command));

    expect([
      await otherEpisodes(member.userId, episodeOf(member)),
      await otherEpisodes(owner.userId, episodeOf(member)),
    ]).toEqual(before);
  });

  it('reads the episode under its lock: waits for a concurrent change of the flag, then answers 409', async () => {
    const { workspaceId, owner, member } = await prepared();
    const { response } = await whileHeld(
      (holder) =>
        holder.query('UPDATE workspace_memberships SET reviewer_eligible = $1 WHERE id = $2', [
          !route.from,
          episodeOf(member),
        ]),
      () =>
        send(owner.token, workspaceId, episodeOf(member), route.command).then((answer) => answer),
    );
    expectError(response, 'MEMBERSHIP_STATE_CONFLICT', 409);
    expect(await eligible(episodeOf(member))).toBe(!route.from);
    expect(await workspaceEventsOf(episodeOf(member))).toEqual([]);
  });

  it('stamps the flag change and its event with a time read after the lock it waited for', async () => {
    const { organizationId, workspaceId, owner, member } = await prepared();
    const { response, released } = await whileHeld(
      (holder) =>
        holder.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [organizationId]),
      () =>
        send(owner.token, workspaceId, episodeOf(member), route.command).then((answer) => answer),
    );
    expectMember(response);
    // Compared in the database, so the microseconds a JavaScript Date drops still count.
    const [stamp] = await testDb().prisma.$queryRaw<unknown[]>`
      SELECT m.updated_at > ${released}::timestamptz AS "updatedAfterWait",
             (SELECT bool_and(e.occurred_at > ${released}::timestamptz)
                FROM membership_events e WHERE e.workspace_membership_id = m.id)
               AS "eventAfterWait"
        FROM workspace_memberships m WHERE m.id = ${episodeOf(member)}::uuid`;
    expect(stamp).toEqual({ updatedAfterWait: true, eventAfterWait: true });
  });
});

describe('grant and revoke', () => {
  it('lets a Workspace Owner revoke their own eligibility', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    expectMember(await grant(owner.token, workspaceId, episodeOf(owner)));

    expect(expectMember(await revoke(owner.token, workspaceId, episodeOf(owner)))).toMatchObject({
      id: episodeOf(owner),
      role: 'OWNER',
      status: 'ACTIVE',
      reviewerEligible: false,
    });
    expect(await workspaceEventsOf(episodeOf(owner))).toEqual([
      { eventType: 'REVIEWER_GRANTED', actorUserId: owner.userId, invitationId: null },
      { eventType: 'REVIEWER_REVOKED', actorUserId: owner.userId, invitationId: null },
    ]);
  });

  it('reads the episode under its lock: a grant waits for a deactivation, then answers 409 MEMBERSHIP_DEACTIVATED', async () => {
    const { organizationId, workspaceId, owner, member } = await ownedWorkspace();
    const before = await organizationSnapshot(organizationId);
    const { response } = await whileHeld(
      (holder) =>
        holder.query(
          `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now()
            WHERE id = $1`,
          [episodeOf(member)],
        ),
      () => grant(owner.token, workspaceId, episodeOf(member)).then((answer) => answer),
    );
    expectError(response, 'MEMBERSHIP_DEACTIVATED', 409);
    const after = await organizationSnapshot(organizationId);
    expect(after).not.toEqual(before);
    expect(await eligible(episodeOf(member))).toBe(false);
    expect(await workspaceEventsOf(episodeOf(member))).toEqual([]);
  });

  // The caller's authority is decided before the episode's state, so a caller without it never
  // learns from a 409 that the ID is a suspended episode of this workspace.
  it.each(
    (['organization member', 'workspace member', 'organization owner'] as const).flatMap((state) =>
      (['deactivated in workspace', 'deactivated in organization'] as const).map(
        (level) => [state, level] as const,
      ),
    ),
  )(
    'answers a caller who is %s as the matrix says, not 409, for a grant to an episode %s',
    async (state, level) => {
      const { organizationId, workspaceId, owner } = await ownedWorkspace();
      const subject = await workspaceActorIn(workspaceId, organizationId, level);
      const caller = await workspaceActorIn(workspaceId, organizationId, state);
      const [status, code] = WRITE[state];
      expectError(
        await grant(caller.token, workspaceId, episodeOf(subject)),
        code as 'NOT_FOUND' | 'FORBIDDEN',
        status,
      );
      expectError(
        await grant(owner.token, workspaceId, episodeOf(subject)),
        'MEMBERSHIP_DEACTIVATED',
        409,
      );
    },
  );

  it.each(['deactivated in workspace', 'deactivated in organization'] as const)(
    'answers only 409 MEMBERSHIP_STATE_CONFLICT to a revoke of an episode %s that is not eligible',
    async (state) => {
      const { organizationId, workspaceId, owner } = await ownedWorkspace();
      const subject = await workspaceActorIn(workspaceId, organizationId, state);
      const before = await organizationSnapshot(organizationId);
      expectError(
        await revoke(owner.token, workspaceId, episodeOf(subject)),
        'MEMBERSHIP_STATE_CONFLICT',
        409,
      );
      expect(await organizationSnapshot(organizationId)).toEqual(before);
    },
  );

  it('a Workspace Owner grants a member and themself, then revokes, one event each', async () => {
    const { workspaceId, owner, member } = await ownedWorkspace();

    const granted = expectMember(await grant(owner.token, workspaceId, episodeOf(member)));
    const self = expectMember(await grant(owner.token, workspaceId, episodeOf(owner)));
    const revoked = expectMember(await revoke(owner.token, workspaceId, episodeOf(member)));

    const [row] = await workspaceEpisodesOf(member.userId);
    const { rows } = await fixtureClient().query<{ joined_at: Date }>(
      'SELECT joined_at FROM workspace_memberships WHERE id = $1',
      [episodeOf(member)],
    );
    expect(granted).toEqual({
      id: episodeOf(member),
      userId: member.userId,
      name: expect.any(String) as string,
      role: 'MEMBER',
      status: 'ACTIVE',
      organizationStatus: 'ACTIVE',
      reviewerEligible: true,
      joinedAt: rows[0]?.joined_at.toISOString(),
      deactivatedAt: null,
    });
    expect(self).toMatchObject({ id: episodeOf(owner), role: 'OWNER', reviewerEligible: true });
    expect(revoked).toMatchObject({ id: episodeOf(member), reviewerEligible: false });
    expect(row).toMatchObject({ status: 'ACTIVE', reviewerEligible: false });
    expect(await eligible(episodeOf(owner))).toBe(true);
    expect(await workspaceEventsOf(episodeOf(member))).toEqual([
      { eventType: 'REVIEWER_GRANTED', actorUserId: owner.userId, invitationId: null },
      { eventType: 'REVIEWER_REVOKED', actorUserId: owner.userId, invitationId: null },
    ]);
    expect(await workspaceEventsOf(episodeOf(owner))).toEqual([
      { eventType: 'REVIEWER_GRANTED', actorUserId: owner.userId, invitationId: null },
    ]);
    // The owner's own read shows the flag of the caller's episode (FR-10).
    expect(
      expectWorkspace(await as(owner.token).get(`/workspaces/${workspaceId}`), 200).membership,
    ).toEqual({ role: 'OWNER', status: 'ACTIVE', reviewerEligible: true });
  });

  it('answers 409 MEMBERSHIP_STATE_CONFLICT to a repeat and writes nothing', async () => {
    const { organizationId, workspaceId, owner, member } = await ownedWorkspace();
    let before = await organizationSnapshot(organizationId);
    expectError(
      await revoke(owner.token, workspaceId, episodeOf(member)),
      'MEMBERSHIP_STATE_CONFLICT',
      409,
    );
    expect(await organizationSnapshot(organizationId)).toEqual(before);
    expectMember(await grant(owner.token, workspaceId, episodeOf(member)));
    before = await organizationSnapshot(organizationId);
    expectError(
      await grant(owner.token, workspaceId, episodeOf(member)),
      'MEMBERSHIP_STATE_CONFLICT',
      409,
    );
    expect(await organizationSnapshot(organizationId)).toEqual(before);
  });

  it.each(['deactivated in workspace', 'deactivated in organization'] as const)(
    'refuses a grant to an episode %s with 409 MEMBERSHIP_DEACTIVATED, also when already eligible',
    async (state) => {
      const { organizationId, workspaceId, owner } = await ownedWorkspace();
      const subject = await workspaceActorIn(workspaceId, organizationId, state);
      for (const flag of [false, true]) {
        await setEligible(episodeOf(subject), flag);
        const before = await organizationSnapshot(organizationId);
        expectError(
          await grant(owner.token, workspaceId, episodeOf(subject)),
          'MEMBERSHIP_DEACTIVATED',
          409,
        );
        expect(await organizationSnapshot(organizationId)).toEqual(before);
      }
    },
  );

  it.each(['deactivated in workspace', 'deactivated in organization'] as const)(
    'revokes eligibility of an episode %s, which stays as it is',
    async (state) => {
      const { organizationId, workspaceId, owner } = await ownedWorkspace();
      const subject = await workspaceActorIn(workspaceId, organizationId, state);
      await setEligible(episodeOf(subject), true);
      const answer = expectMember(await revoke(owner.token, workspaceId, episodeOf(subject)));
      expect(answer).toMatchObject(
        state === 'deactivated in workspace'
          ? { status: 'DEACTIVATED', organizationStatus: 'ACTIVE', reviewerEligible: false }
          : { status: 'ACTIVE', organizationStatus: 'DEACTIVATED', reviewerEligible: false },
      );
      expect(await workspaceEventsOf(episodeOf(subject))).toEqual([
        { eventType: 'REVIEWER_REVOKED', actorUserId: owner.userId, invitationId: null },
      ]);
    },
  );

  it('revokes the last eligible reviewer of a review-enabled workspace and keeps the membership and the policy', async () => {
    const { workspaceId, owner, member } = await ownedWorkspace();
    await setEligible(episodeOf(member), true);
    const workspaceBefore = expectWorkspace(
      await as(owner.token).get(`/workspaces/${workspaceId}`),
      200,
    );
    expect(workspaceBefore.reviewRequired).toBe(true);

    expect(expectMember(await revoke(owner.token, workspaceId, episodeOf(member)))).toMatchObject({
      status: 'ACTIVE',
      organizationStatus: 'ACTIVE',
      reviewerEligible: false,
    });

    const { rows } = await fixtureClient().query<{ count: string }>(
      `SELECT count(*)::text AS count FROM workspace_memberships
        WHERE workspace_id = $1 AND reviewer_eligible`,
      [workspaceId],
    );
    expect(rows[0]?.count).toBe('0');
    expect(expectWorkspace(await as(owner.token).get(`/workspaces/${workspaceId}`), 200)).toEqual(
      workspaceBefore,
    );
  });

  it('starts a new episode after a removal not eligible, through the API only (FR-12)', async () => {
    const { workspace, workspaceOwner } = await activeWorkspace();
    const returning = await verifiedAccount();
    const join = async () => {
      const invitation = expectInvitation(
        await as(workspaceOwner.token)
          .post(`/workspaces/${workspace.id}/invitations`)
          .send({ email: returning.email, role: 'MEMBER' }),
        201,
      );
      expectAcceptance(await accept(returning.token, await tokenOfInvitation(invitation.id)));
      const current = (await workspaceEpisodesOf(returning.userId)).find(
        (episode) => episode.status === 'ACTIVE',
      );
      if (current === undefined) throw new Error('No current episode.');
      return current.id;
    };
    const first = await join();
    expectMember(await grant(workspaceOwner.token, workspace.id, first));
    expectWorkspaceMember(
      await as(workspaceOwner.token).post(`/workspaces/${workspace.id}/members/${first}/remove`),
    );

    const second = await join();

    expect(second).not.toBe(first);
    expect(await eligible(first)).toBe(true);
    expect(await eligible(second)).toBe(false);
  });
});

describe('the field in the B3 routes', () => {
  it('the member list and an administration answer carry each episode its own flag', async () => {
    const { workspaceId, owner, member } = await ownedWorkspace();
    expectMember(await grant(owner.token, workspaceId, episodeOf(member)));

    const response = await as(member.token).get(`/workspaces/${workspaceId}/members`);
    expect(response.status).toBe(200);
    const page = pageOfMembers.parse(response.body).data;
    expect(page.map((item) => [item.id, item.reviewerEligible])).toEqual([
      [episodeOf(owner), false],
      [episodeOf(member), true],
    ]);
    expect(
      expectWorkspaceMember(
        await as(owner.token).post(
          `/workspaces/${workspaceId}/members/${episodeOf(member)}/deactivate`,
        ),
      ),
    ).toMatchObject({ status: 'DEACTIVATED', reviewerEligible: true });
  });
});

it('shares the 120 workspace writes per account and hour with the settings routes, then answers 429', async () => {
  const { workspaceId, owner, member } = await ownedWorkspace();
  for (let attempt = 0; attempt < 60; attempt += 1) {
    expectMember(await grant(owner.token, workspaceId, episodeOf(member)));
    expectMember(await revoke(owner.token, workspaceId, episodeOf(member)));
  }
  expectLimited(await grant(owner.token, workspaceId, episodeOf(member)), 3600);
  expectLimited(await revoke(owner.token, workspaceId, episodeOf(member)), 3600);
  expectLimited(
    await as(owner.token).patch(`/workspaces/${workspaceId}`).send({ name: 'One too many' }),
    3600,
  );
  expect(await eligible(episodeOf(member))).toBe(false);
});

it('never logs an email address, a name, a password, a token or a cookie', async () => {
  // At least one account and one log line of every kind before the check.
  await verifiedAccount();
  expectNoSecretLogged();
});
