// The workspace invitation routes through HTTP on real PostgreSQL: issue by an effective
// Workspace Owner or an active Organization Owner (FR-07), the answer to every caller state (404
// without a current episode in reach, 403 for a DEACTIVATED one or a MEMBER), the tenant boundary, the duplicate and expiry rules per scope (D-19, ERD §5.2),
// the recipient checks (ALREADY_HAS_ROLE, D-24 readmission), the pending workspace (FR-06),
// cancel and resend, the list, the locks of System Design §4.8.3, the shared rate limits and the
// log events, with two writers forced to queue. Acceptance is proven in workspace-invitation-acceptance.e2e-spec.ts, the email in
// send-email.int-spec.ts.
import { type ErrorCode, invitationSchema, paginatedEnvelopeSchema } from '@workaholyx/contracts';
import type { Response } from 'supertest';
import type { LockEvent } from '../../src/common/database/transaction';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { waitUntilBlocked } from '../support/barrier';
import { insertOrganizationMembership, insertWorkspaceMembership } from '../support/fixtures';
import {
  account,
  actorIn,
  api,
  as,
  expectError,
  expectFields,
  expectInvitation,
  expectLimited,
  expectNoSecretLogged,
  fakeEmail,
  fixtureClient,
  idleInTransactionPid,
  INFO,
  invitationJobsOf,
  invitationsOf,
  lockWaiterPid,
  logged,
  logMark,
  openClient,
  organizationSnapshot,
  ownedOrganization,
  setupGovernanceApp,
  testDb,
  uniqueName,
  useBarrier,
  useTransactionHooks,
  verifiedAccount,
  WARN,
  WORKSPACE_ACTOR_STATES,
  type WorkspaceActorState,
  workspaceActorIn,
  workspaceIn,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

const SEVEN_DAYS = 7 * 24 * 3600;
const PAST = new Date('2026-11-01T00:00:00.000Z');
const pageOfInvitations = paginatedEnvelopeSchema(invitationSchema);

const invitationsPath = (workspaceId: string): string => `/workspaces/${workspaceId}/invitations`;

function issue(token: string, workspaceId: string, email: string, role = 'MEMBER') {
  return as(token).post(invitationsPath(workspaceId)).send({ email, role });
}

const cancel = (token: string, workspaceId: string, invitationId: string) =>
  as(token).post(`${invitationsPath(workspaceId)}/${invitationId}/cancel`);

const resend = (token: string, workspaceId: string, invitationId: string) =>
  as(token).post(`${invitationsPath(workspaceId)}/${invitationId}/resend`);

const list = (token: string, workspaceId: string) => as(token).get(invitationsPath(workspaceId));

/** The name of a workspace, read from its row. */
async function nameOf(workspaceId: string): Promise<string> {
  const { rows } = await fixtureClient().query<{ name: string }>(
    'SELECT name FROM workspaces WHERE id = $1',
    [workspaceId],
  );
  return rows[0]?.name ?? '';
}

/**
 * An organization, its creator (an active Organization Owner), an ACTIVE workspace with an
 * effective Workspace Owner who is an organization MEMBER, and the workspace's name.
 */
async function ownedWorkspace() {
  const { owner, organization } = await ownedOrganization();
  const workspaceId = await workspaceIn(organization.id, owner.userId);
  const workspaceOwner = await workspaceActorIn(workspaceId, organization.id, 'workspace owner');
  return { owner, organization, workspaceId, workspaceOwner, name: await nameOf(workspaceId) };
}

/** As ownedWorkspace, with one pending invitation issued by the Workspace Owner. */
async function invited(role = 'MEMBER') {
  const setup = await ownedWorkspace();
  const email = fakeEmail();
  const invitation = expectInvitation(
    await issue(setup.workspaceOwner.token, setup.workspaceId, email, role),
    201,
  );
  return { ...setup, email, invitation };
}

/** The pending invitations of the organization, without the fixtures' ACCEPTED ones. */
async function pendingOf(organizationId: string) {
  return (await invitationsOf(organizationId)).filter((row) => row.status !== 'ACCEPTED');
}

/** A verified account whose latest organization episode ended for `reasons`, oldest first. */
async function formerMember(organizationId: string, ...reasons: ('REMOVED' | 'LEFT')[]) {
  const recipient = await verifiedAccount();
  for (const [index, endReason] of reasons.entries()) {
    await insertOrganizationMembership(fixtureClient(), {
      organizationId,
      userId: recipient.userId,
      role: 'MEMBER',
      status: 'ENDED',
      endReason,
      endedAt: new Date(PAST.getTime() + index * 1000),
    });
  }
  return recipient;
}

/** Every field of a workspace invitation log line: IDs and an outcome, nothing a user typed. */
const LOG_FIELDS = [
  'event',
  'invitationId',
  'level',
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

describe('POST /workspaces/:workspaceId/invitations', () => {
  it("commits one pending row of the workspace whose verifier is the derived token's, and one email job", async () => {
    const { organization, workspaceId, workspaceOwner, name } = await ownedWorkspace();
    const email = fakeEmail();
    const mark = logMark();

    const invitation = expectInvitation(
      await issue(workspaceOwner.token, workspaceId, `  ${email.toUpperCase()} `),
      201,
    );

    expect(invitation).toMatchObject({
      workspace: { id: workspaceId, name },
      email,
      role: 'MEMBER',
      status: 'PENDING',
      inviterUserId: workspaceOwner.userId,
    });
    const rows = await pendingOf(organization.id);
    expect(rows).toEqual([
      expect.objectContaining({
        id: invitation.id,
        email,
        role: 'MEMBER',
        status: 'PENDING',
        workspaceId,
        inviterUserId: workspaceOwner.userId,
        replacesInvitationId: null,
        verifierMatches: true,
        lifetimeSeconds: SEVEN_DAYS,
        closed: false,
      }),
    ]);
    expect(await invitationJobsOf(organization.id)).toEqual([
      {
        payload: { invitationId: invitation.id },
        idempotencyKey: `send-email:invitation:${invitation.id}`,
        maxAttempts: 8,
      },
    ]);
    const lines = logged('invitation.create', mark);
    expect(lines).toHaveLength(1);
    expect(Object.keys(lines[0] ?? {}).sort()).toEqual(LOG_FIELDS);
    expect(lines[0]).toMatchObject({
      level: INFO,
      outcome: 'OK',
      userId: workspaceOwner.userId,
      organizationId: organization.id,
      workspaceId,
      invitationId: invitation.id,
    });
  });

  it('lets an active Organization Owner without a workspace episode issue', async () => {
    const { owner, workspaceId } = await ownedWorkspace();

    const invitation = expectInvitation(await issue(owner.token, workspaceId, fakeEmail()), 201);

    expect(invitation.inviterUserId).toBe(owner.userId);
  });

  it('lets the sole Workspace Owner invite a second owner (AC-02)', async () => {
    const { workspaceId, workspaceOwner } = await ownedWorkspace();

    const invitation = expectInvitation(
      await issue(workspaceOwner.token, workspaceId, fakeEmail(), 'OWNER'),
      201,
    );

    expect(invitation).toMatchObject({ role: 'OWNER', inviterUserId: workspaceOwner.userId });
  });

  it('answers a repeat for the same address and role with the same invitation: 200, no row, no job, same expiry', async () => {
    const { organization, workspaceId, workspaceOwner, owner, email, invitation } = await invited();
    const mark = logMark();

    const repeat = expectInvitation(await issue(owner.token, workspaceId, email), 200);

    expect(repeat).toEqual(invitation);
    expect(await pendingOf(organization.id)).toHaveLength(1);
    expect(await invitationJobsOf(organization.id)).toHaveLength(1);
    expect(repeat.inviterUserId).toBe(workspaceOwner.userId);
    expect(logged('invitation.create', mark)).toMatchObject([
      { outcome: 'EXISTING', workspaceId, invitationId: invitation.id },
    ]);
  });

  it('marks a pending invitation past its expiry EXPIRED and creates a new one', async () => {
    const { organization, workspaceId, workspaceOwner, email, invitation } = await invited();
    await fixtureClient().query(
      "UPDATE invitations SET expires_at = now() - interval '1 second' WHERE id = $1",
      [invitation.id],
    );

    const fresh = expectInvitation(await issue(workspaceOwner.token, workspaceId, email), 201);

    expect(fresh.id).not.toBe(invitation.id);
    expect(await pendingOf(organization.id)).toEqual([
      expect.objectContaining({ id: invitation.id, status: 'EXPIRED', closed: true }),
      expect.objectContaining({ id: fresh.id, status: 'PENDING', workspaceId }),
    ]);
  });

  it('keeps the same address and role in two workspaces and at organization scope as separate invitations', async () => {
    const { owner, organization, workspaceId } = await ownedWorkspace();
    const second = await workspaceIn(organization.id, owner.userId);
    const email = fakeEmail();

    const first = expectInvitation(await issue(owner.token, workspaceId, email), 201);
    const other = expectInvitation(await issue(owner.token, second, email), 201);
    const organizationWide = expectInvitation(
      await as(owner.token)
        .post(`/organizations/${organization.id}/invitations`)
        .send({ email, role: 'MEMBER' }),
      201,
    );

    expect(new Set([first.id, other.id, organizationWide.id]).size).toBe(3);
    expect(organizationWide.workspace).toBeNull();
    expect(
      (await pendingOf(organization.id)).map(({ workspaceId: scope, status }) => [scope, status]),
    ).toEqual([
      [workspaceId, 'PENDING'],
      [second, 'PENDING'],
      [null, 'PENDING'],
    ]);
  });

  it.each<[string, 'MEMBER' | 'OWNER', 'ACTIVE' | 'DEACTIVATED', 'MEMBER' | 'OWNER', number]>([
    ['an active MEMBER, invited as MEMBER: 409', 'MEMBER', 'ACTIVE', 'MEMBER', 409],
    ['an active MEMBER, invited as OWNER: 201', 'MEMBER', 'ACTIVE', 'OWNER', 201],
    ['an active OWNER, invited as MEMBER: 409', 'OWNER', 'ACTIVE', 'MEMBER', 409],
    ['an active OWNER, invited as OWNER: 409', 'OWNER', 'ACTIVE', 'OWNER', 409],
    ['a DEACTIVATED OWNER, invited as OWNER: 201', 'OWNER', 'DEACTIVATED', 'OWNER', 201],
  ])(
    'a recipient who is, in the workspace, %s',
    async (_case, heldRole, heldStatus, invitedRole, expected) => {
      const { organization, workspaceId, workspaceOwner } = await ownedWorkspace();
      const recipient = await verifiedAccount();
      const episodeId = await insertOrganizationMembership(fixtureClient(), {
        organizationId: organization.id,
        userId: recipient.userId,
        role: 'MEMBER',
      });
      await insertWorkspaceMembership(fixtureClient(), {
        workspaceId,
        organizationId: organization.id,
        userId: recipient.userId,
        organizationMembershipId: episodeId,
        role: heldRole,
        status: heldStatus,
        deactivatedAt: heldStatus === 'DEACTIVATED' ? PAST : null,
      });
      const before = await organizationSnapshot(organization.id);

      const response = await issue(workspaceOwner.token, workspaceId, recipient.email, invitedRole);

      if (expected === 201) {
        expectInvitation(response, 201);
        return;
      }
      expectError(response, 'ALREADY_HAS_ROLE', 409);
      expect(await organizationSnapshot(organization.id)).toEqual(before);
    },
  );

  it('does not count a holder of the role in another workspace of the organization', async () => {
    const { organization, workspaceId, workspaceOwner } = await ownedWorkspace();
    const elsewhere = await workspaceActorIn(workspaceId, organization.id, 'other workspace owner');

    expectInvitation(await issue(workspaceOwner.token, workspaceId, elsewhere.email, 'OWNER'), 201);
  });

  it('takes only OWNER invitations into a pending workspace, from an Organization Owner', async () => {
    const { owner, organization } = await ownedOrganization();
    const workspaceId = await workspaceIn(organization.id, owner.userId, 'PENDING_ACTIVATION');
    const before = await organizationSnapshot(organization.id);
    const mark = logMark();

    expectError(
      await issue(owner.token, workspaceId, fakeEmail(), 'MEMBER'),
      'WORKSPACE_NOT_ACTIVE',
      409,
    );
    expect(await organizationSnapshot(organization.id)).toEqual(before);
    expect(logged('invitation.create', mark)).toMatchObject([
      { level: WARN, outcome: 'WORKSPACE_NOT_ACTIVE', workspaceId },
    ]);

    const invitation = expectInvitation(
      await issue(owner.token, workspaceId, fakeEmail(), 'OWNER'),
      201,
    );
    expect(invitation.workspace?.id).toBe(workspaceId);
  });

  it('refuses an invalid body or path with field paths and commits nothing', async () => {
    const { organization, workspaceId, workspaceOwner } = await ownedWorkspace();
    const post = (body: object) =>
      as(workspaceOwner.token).post(invitationsPath(workspaceId)).send(body);

    expectFields(await post({ email: 'not-an-address', role: 'MEMBER' }), ['body.email']);
    expectFields(await post({ email: fakeEmail(), role: 'ADMIN' }), ['body.role']);
    expectFields(await post({ email: fakeEmail(), role: 'MEMBER', workspaceId: uuidv7() }), [
      'body.workspaceId',
    ]);
    expectFields(
      await as(workspaceOwner.token)
        .post(invitationsPath('not-a-uuid'))
        .send({ email: fakeEmail(), role: 'MEMBER' }),
      ['params.workspaceId'],
    );
    expect(await pendingOf(organization.id)).toEqual([]);
  });
});

describe('readmission at issue (D-24)', () => {
  it('refuses a Workspace Owner the invitation of a removed person and lets an Organization Owner issue it', async () => {
    const { owner, organization, workspaceId, workspaceOwner } = await ownedWorkspace();
    const removed = await formerMember(organization.id, 'REMOVED');
    const before = await organizationSnapshot(organization.id);
    const mark = logMark();

    for (const role of ['MEMBER', 'OWNER']) {
      expectError(
        await issue(workspaceOwner.token, workspaceId, removed.email, role),
        'READMISSION_NOT_ALLOWED',
        403,
      );
    }
    expect(await organizationSnapshot(organization.id)).toEqual(before);
    expect(logged('invitation.create', mark)).toMatchObject([
      { level: WARN, outcome: 'READMISSION_NOT_ALLOWED', workspaceId },
      { level: WARN, outcome: 'READMISSION_NOT_ALLOWED', workspaceId },
    ]);

    const invitation = expectInvitation(await issue(owner.token, workspaceId, removed.email), 201);
    expect(invitation.inviterUserId).toBe(owner.userId);
  });

  it.each<[string, ('REMOVED' | 'LEFT')[]]>([
    ['who left', ['LEFT']],
    ['whose latest episode ended as LEFT after a removal', ['REMOVED', 'LEFT']],
  ])('lets a Workspace Owner invite a person %s', async (_case, reasons) => {
    const { organization, workspaceId, workspaceOwner } = await ownedWorkspace();
    const former = await formerMember(organization.id, ...reasons);

    expectInvitation(await issue(workspaceOwner.token, workspaceId, former.email), 201);
  });

  it('refuses a Workspace Owner a person whose latest episode ended as REMOVED after a departure', async () => {
    const { workspaceId, workspaceOwner, organization } = await ownedWorkspace();
    const former = await formerMember(organization.id, 'LEFT', 'REMOVED');

    expectError(
      await issue(workspaceOwner.token, workspaceId, former.email),
      'READMISSION_NOT_ALLOWED',
      403,
    );
  });

  it('lets a Workspace Owner invite a removed person who holds a current organization episode again, an address without an account, and a person removed from another organization', async () => {
    const { workspaceId, workspaceOwner, organization } = await ownedWorkspace();
    const returned = await formerMember(organization.id, 'REMOVED');
    await insertOrganizationMembership(fixtureClient(), {
      organizationId: organization.id,
      userId: returned.userId,
      role: 'MEMBER',
    });
    const elsewhere = await ownedOrganization();
    const removedElsewhere = await formerMember(elsewhere.organization.id, 'REMOVED');

    for (const email of [returned.email, fakeEmail(), removedElsewhere.email]) {
      expectInvitation(await issue(workspaceOwner.token, workspaceId, email), 201);
    }
  });
});

describe('cancel and resend', () => {
  it('cancels a pending invitation once, then answers 404', async () => {
    const { organization, workspaceId, workspaceOwner, invitation } = await invited();

    const cancelled = expectInvitation(
      await cancel(workspaceOwner.token, workspaceId, invitation.id),
      200,
    );

    expect(cancelled).toMatchObject({ id: invitation.id, status: 'CANCELLED' });
    expect(cancelled.workspace?.id).toBe(workspaceId);
    expect(await pendingOf(organization.id)).toEqual([
      expect.objectContaining({ id: invitation.id, status: 'CANCELLED', closed: true }),
    ]);
    expectError(await cancel(workspaceOwner.token, workspaceId, invitation.id), 'NOT_FOUND', 404);
  });

  it('replaces the invitation: a new row of the workspace naming the old one, issued by the resending Organization Owner', async () => {
    const { owner, organization, workspaceId, name, email, invitation } = await invited('OWNER');
    const mark = logMark();

    const replacement = expectInvitation(
      await resend(owner.token, workspaceId, invitation.id),
      201,
    );

    expect(replacement).toMatchObject({
      workspace: { id: workspaceId, name },
      email,
      role: 'OWNER',
      status: 'PENDING',
      inviterUserId: owner.userId,
    });
    expect(await pendingOf(organization.id)).toEqual([
      expect.objectContaining({ id: invitation.id, status: 'SUPERSEDED', closed: true }),
      expect.objectContaining({
        id: replacement.id,
        workspaceId,
        replacesInvitationId: invitation.id,
        verifierMatches: true,
        status: 'PENDING',
      }),
    ]);
    expect(await invitationJobsOf(organization.id)).toHaveLength(2);
    const lines = logged('invitation.resend', mark);
    expect(lines).toMatchObject([
      {
        outcome: 'OK',
        organizationId: organization.id,
        workspaceId,
        invitationId: invitation.id,
        replacementId: replacement.id,
      },
    ]);
  });

  it('checks readmission again: a Workspace Owner cannot resend to a person removed since, an Organization Owner can', async () => {
    const { owner, organization, workspaceId, workspaceOwner } = await ownedWorkspace();
    const recipient = await verifiedAccount();
    const episodeId = await insertOrganizationMembership(fixtureClient(), {
      organizationId: organization.id,
      userId: recipient.userId,
      role: 'MEMBER',
    });
    const invitation = expectInvitation(
      await issue(workspaceOwner.token, workspaceId, recipient.email),
      201,
    );
    await fixtureClient().query(
      "UPDATE organization_memberships SET status = 'ENDED', end_reason = 'REMOVED', ended_at = now() WHERE id = $1",
      [episodeId],
    );
    const before = await organizationSnapshot(organization.id);

    expectError(
      await resend(workspaceOwner.token, workspaceId, invitation.id),
      'READMISSION_NOT_ALLOWED',
      403,
    );
    expect(await organizationSnapshot(organization.id)).toEqual(before);

    expectInvitation(await resend(owner.token, workspaceId, invitation.id), 201);
  });

  it('answers 409 ALREADY_HAS_ROLE when the recipient holds the role by now, and changes nothing', async () => {
    const { organization, workspaceId, workspaceOwner, invitation } = await invited();
    const holder = await workspaceActorIn(workspaceId, organization.id, 'workspace member');
    await fixtureClient().query('UPDATE users SET email = $1 WHERE id = $2', [
      invitation.email,
      holder.userId,
    ]);
    const before = await organizationSnapshot(organization.id);

    expectError(
      await resend(workspaceOwner.token, workspaceId, invitation.id),
      'ALREADY_HAS_ROLE',
      409,
    );
    expect(await organizationSnapshot(organization.id)).toEqual(before);
  });

  it.each([
    ['cancel', cancel],
    ['resend', resend],
  ])(
    '%s answers 404 for an invitation of another workspace, of the organization itself, of another organization and an unknown ID',
    async (_name, command) => {
      const { owner, organization, workspaceId } = await ownedWorkspace();
      const sibling = await workspaceIn(organization.id, owner.userId);
      const siblingInvitation = expectInvitation(
        await issue(owner.token, sibling, fakeEmail()),
        201,
      );
      const organizationInvitation = expectInvitation(
        await as(owner.token)
          .post(`/organizations/${organization.id}/invitations`)
          .send({ email: fakeEmail(), role: 'MEMBER' }),
        201,
      );
      const other = await invited();
      const before = await organizationSnapshot(organization.id);

      for (const id of [
        siblingInvitation.id,
        organizationInvitation.id,
        other.invitation.id,
        uuidv7(),
      ]) {
        expectError(await command(owner.token, workspaceId, id), 'NOT_FOUND', 404);
      }
      expect(await organizationSnapshot(organization.id)).toEqual(before);
      expect(await pendingOf(other.organization.id)).toEqual([
        expect.objectContaining({ id: other.invitation.id, status: 'PENDING' }),
      ]);
    },
  );

  it('answers 404 under an organization route for a workspace invitation', async () => {
    const { owner, organization, invitation } = await invited();

    for (const verb of ['cancel', 'resend']) {
      expectError(
        await as(owner.token).post(
          `/organizations/${organization.id}/invitations/${invitation.id}/${verb}`,
        ),
        'NOT_FOUND',
        404,
      );
    }
    expect(await pendingOf(organization.id)).toEqual([
      expect.objectContaining({ id: invitation.id, status: 'PENDING' }),
    ]);
  });
});

describe('GET /workspaces/:workspaceId/invitations', () => {
  it("pages the workspace's pending, unexpired invitations only, oldest first, each naming the workspace", async () => {
    const { owner, organization, workspaceId, workspaceOwner, name } = await ownedWorkspace();
    const ids: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      ids.push(
        expectInvitation(await issue(workspaceOwner.token, workspaceId, fakeEmail()), 201).id,
      );
    }
    const [kept1, cancelled, kept2, kept3] = ids as [string, string, string, string];
    expectInvitation(await cancel(workspaceOwner.token, workspaceId, cancelled), 200);
    const sibling = await workspaceIn(organization.id, owner.userId);
    expectInvitation(await issue(owner.token, sibling, fakeEmail()), 201);
    await as(owner.token)
      .post(`/organizations/${organization.id}/invitations`)
      .send({ email: fakeEmail(), role: 'MEMBER' });
    const path = invitationsPath(workspaceId);

    const first = pageOfInvitations.parse(
      (await as(owner.token).get(path).query({ limit: '2' })).body,
    );
    expect(first).toMatchObject({ status: 200, code: 'OK', errors: null });
    expect(first.data.map((item) => item.id)).toEqual([kept1, kept2]);
    expect(first.data.map((item) => item.workspace)).toEqual([
      { id: workspaceId, name },
      { id: workspaceId, name },
    ]);
    expect(first.meta).toEqual({ nextCursor: kept2, hasMore: true, limit: 2 });
    const second = pageOfInvitations.parse(
      (await as(workspaceOwner.token).get(path).query({ limit: '2', cursor: kept2 })).body,
    );
    expect(second.data.map((item) => item.id)).toEqual([kept3]);
    expect(second.meta).toEqual({ nextCursor: null, hasMore: false, limit: 2 });
  });

  it("lists the workspace's invitations in its organization's list, each naming its workspace", async () => {
    const { owner, organization, workspaceId, name, invitation } = await invited();

    const page = pageOfInvitations.parse(
      (await as(owner.token).get(`/organizations/${organization.id}/invitations`)).body,
    );

    expect(page.data).toEqual([invitation]);
    expect(page.data[0]?.workspace).toEqual({ id: workspaceId, name });
  });

  it('refuses a malformed workspace ID, cursor or limit with its field path', async () => {
    const { owner, organization, workspaceId, workspaceOwner } = await invited();
    const sibling = await workspaceIn(organization.id, owner.userId);
    const foreign = expectInvitation(await issue(owner.token, sibling, fakeEmail()), 201);
    const path = invitationsPath(workspaceId);

    expectFields(await list(workspaceOwner.token, 'not-a-uuid'), ['params.workspaceId']);
    expectFields(await as(workspaceOwner.token).get(path).query({ cursor: 'not-an-id' }), [
      'query.cursor',
    ]);
    expectFields(await as(workspaceOwner.token).get(path).query({ cursor: foreign.id }), [
      'query.cursor',
    ]);
    expectFields(await as(workspaceOwner.token).get(path).query({ limit: '101' }), ['query.limit']);
  });
});

describe('cancel and resend with malformed IDs', () => {
  it.each([
    ['cancel', cancel, 200],
    ['resend', resend, 201],
  ] as const)(
    '%s refuses a malformed workspace or invitation ID with its field path and accepts an upper-case one',
    async (_name, command, status) => {
      const { organization, workspaceId, workspaceOwner, invitation } = await invited();
      const before = await pendingOf(organization.id);

      expectFields(await command(workspaceOwner.token, workspaceId, 'not-an-id'), [
        'params.invitationId',
      ]);
      expectFields(await command(workspaceOwner.token, 'not-a-uuid', invitation.id), [
        'params.workspaceId',
      ]);
      expect(await pendingOf(organization.id)).toEqual(before);

      expectInvitation(
        await command(workspaceOwner.token, workspaceId, invitation.id.toUpperCase()),
        status,
      );
      expect(
        (await invitationsOf(organization.id)).find((row) => row.id === invitation.id),
      ).toMatchObject({ status: status === 200 ? 'CANCELLED' : 'SUPERSEDED' });
    },
  );
});

describe('who may issue, list, cancel and resend', () => {
  const ROUTES = {
    issue: (token: string, workspaceId: string) => issue(token, workspaceId, fakeEmail()),
    list: (token: string, workspaceId: string) => list(token, workspaceId),
    cancel: (token: string, workspaceId: string, invitationId: string) =>
      cancel(token, workspaceId, invitationId),
    resend: (token: string, workspaceId: string, invitationId: string) =>
      resend(token, workspaceId, invitationId),
  };
  const ALLOWED = { issue: 201, list: 200, cancel: 200, resend: 201 };
  const REFUSED: Record<WorkspaceActorState, [ErrorCode, number] | null> = {
    none: ['NOT_FOUND', 404],
    'organization member': ['NOT_FOUND', 404],
    'deactivated organization member': ['NOT_FOUND', 404],
    'ended in workspace': ['NOT_FOUND', 404],
    'deactivated in workspace': ['FORBIDDEN', 403],
    'deactivated in organization': ['FORBIDDEN', 403],
    'workspace member': ['FORBIDDEN', 403],
    'workspace owner': null,
    'organization owner': null,
    'other workspace owner': ['NOT_FOUND', 404],
  };
  const cells = Object.keys(ROUTES).flatMap((route) =>
    WORKSPACE_ACTOR_STATES.map((state) => [route as keyof typeof ROUTES, state] as const),
  );

  it.each(cells)('%s by a caller who is %s', async (route, state) => {
    const { organization, workspaceId, invitation } = await invited();
    const caller = await workspaceActorIn(workspaceId, organization.id, state);
    const before = await organizationSnapshot(organization.id);

    const response: Response = await ROUTES[route](caller.token, workspaceId, invitation.id);

    const refused = REFUSED[state];
    if (refused === null) {
      expect(response.status).toBe(ALLOWED[route]);
      return;
    }
    expectError(response, refused[0], refused[1]);
    expect(await organizationSnapshot(organization.id)).toEqual(before);
    expect(await invitationJobsOf(organization.id)).toHaveLength(1);
  });

  it.each<['MEMBER' | 'OWNER', 'ACTIVE' | 'DEACTIVATED']>([
    ['MEMBER', 'ACTIVE'],
    ['MEMBER', 'DEACTIVATED'],
    ['OWNER', 'DEACTIVATED'],
  ])(
    'lets an active Organization Owner whose own workspace episode is %s %s use all four routes',
    async (role, status) => {
      const { organization, workspaceId, workspaceOwner, invitation } = await invited();
      const second = expectInvitation(
        await issue(workspaceOwner.token, workspaceId, fakeEmail()),
        201,
      );
      const organizationOwner = await actorIn(organization.id, 'owner');
      await insertWorkspaceMembership(fixtureClient(), {
        workspaceId,
        organizationId: organization.id,
        userId: organizationOwner.userId,
        organizationMembershipId: organizationOwner.episodeId ?? '',
        role,
        status,
        deactivatedAt: status === 'DEACTIVATED' ? PAST : null,
      });

      expectInvitation(await issue(organizationOwner.token, workspaceId, fakeEmail()), 201);
      expect((await list(organizationOwner.token, workspaceId)).status).toBe(200);
      expectInvitation(await cancel(organizationOwner.token, workspaceId, invitation.id), 200);
      expectInvitation(await resend(organizationOwner.token, workspaceId, second.id), 201);
    },
  );

  it.each(Object.keys(ROUTES))(
    '%s answers 404 for an unknown workspace and for a workspace of another organization',
    async (route) => {
      const { owner, workspaceId: foreign } = await ownedWorkspace();
      const mine = await ownedWorkspace();
      const unknown = uuidv7();

      for (const workspaceId of [unknown, foreign]) {
        expectError(
          await ROUTES[route as keyof typeof ROUTES](mine.owner.token, workspaceId, uuidv7()),
          'NOT_FOUND',
          404,
        );
      }
      expect(owner.userId).not.toBe(mine.owner.userId);
    },
  );

  it.each(Object.keys(ROUTES))(
    '%s answers 401 without a session and 403 to an unverified account',
    async (route) => {
      const { workspaceId, invitation } = await invited();
      const path =
        route === 'issue' || route === 'list'
          ? invitationsPath(workspaceId)
          : `${invitationsPath(workspaceId)}/${invitation.id}/${route}`;
      const anonymous = route === 'list' ? api().get(path) : api().post(path).send({});
      expectError(await anonymous, 'UNAUTHENTICATED', 401);

      const unverified = await account();
      expectError(
        await ROUTES[route as keyof typeof ROUTES](unverified.token, workspaceId, invitation.id),
        'EMAIL_NOT_VERIFIED',
        403,
      );
    },
  );
});

describe('locks', () => {
  it('takes the organization row, then the workspace row, then the invitation row', async () => {
    const { organization, workspaceId, workspaceOwner, email, invitation } = await invited();
    const locks: LockEvent[] = [];
    useTransactionHooks({
      beforeLock: (event) => {
        if (event.label.startsWith('invitation.')) locks.push(event);
      },
    });
    const organizationLock = {
      level: 'organization',
      table: 'organizations',
      ids: [organization.id],
      mode: 'UPDATE',
    };
    const workspaceLock = {
      level: 'workspace',
      table: 'workspaces',
      ids: [workspaceId],
      mode: 'UPDATE',
    };
    const invitationLock = (id: string) => ({
      level: 'entity',
      table: 'invitations',
      ids: [id],
      mode: 'UPDATE',
    });

    expectInvitation(await issue(workspaceOwner.token, workspaceId, fakeEmail()), 201);
    expectInvitation(await issue(workspaceOwner.token, workspaceId, email), 200);
    const replacement = expectInvitation(
      await resend(workspaceOwner.token, workspaceId, invitation.id),
      201,
    );
    expectInvitation(await cancel(workspaceOwner.token, workspaceId, replacement.id), 200);

    expect(
      locks.map(({ label, level, table, ids, mode }) => [label, { level, table, ids, mode }]),
    ).toEqual([
      ['invitation.create', organizationLock],
      ['invitation.create', workspaceLock],
      ['invitation.create', organizationLock],
      ['invitation.create', workspaceLock],
      ['invitation.create', invitationLock(invitation.id)],
      ['invitation.resend', organizationLock],
      ['invitation.resend', workspaceLock],
      ['invitation.resend', invitationLock(invitation.id)],
      ['invitation.cancel', organizationLock],
      ['invitation.cancel', workspaceLock],
      ['invitation.cancel', invitationLock(replacement.id)],
    ]);
  });

  it('reads the workspace again under its lock: an invitation into a workspace activated since is accepted as a MEMBER one', async () => {
    const { owner, organization } = await ownedOrganization();
    const workspaceId = await workspaceIn(organization.id, owner.userId, 'PENDING_ACTIVATION');
    useTransactionHooks({
      beforeLock: async (event) => {
        if (event.label === 'invitation.create' && event.level === 'workspace') {
          await fixtureClient().query(
            "UPDATE workspaces SET status = 'ACTIVE', activated_at = now() WHERE id = $1",
            [workspaceId],
          );
        }
      },
    });

    expectInvitation(await issue(owner.token, workspaceId, fakeEmail(), 'MEMBER'), 201);
  });
});

describe('the order of the issue checks', () => {
  it('answers a repeat with 403 once the recipient was removed, not with the pending invitation', async () => {
    const { organization, workspaceId, workspaceOwner } = await ownedWorkspace();
    const recipient = await actorIn(organization.id, 'member');
    expectInvitation(await issue(workspaceOwner.token, workspaceId, recipient.email), 201);
    await fixtureClient().query(
      "UPDATE organization_memberships SET status = 'ENDED', end_reason = 'REMOVED', ended_at = now() WHERE id = $1",
      [recipient.episodeId],
    );

    expectError(
      await issue(workspaceOwner.token, workspaceId, recipient.email),
      'READMISSION_NOT_ALLOWED',
      403,
    );
  });

  it('answers a repeat with 409 once the recipient holds the role, not with the pending invitation', async () => {
    const { organization, workspaceId, workspaceOwner } = await ownedWorkspace();
    const recipient = await actorIn(organization.id, 'member');
    const invitation = expectInvitation(
      await issue(workspaceOwner.token, workspaceId, recipient.email),
      201,
    );
    await insertWorkspaceMembership(fixtureClient(), {
      workspaceId,
      organizationId: organization.id,
      userId: recipient.userId,
      organizationMembershipId: recipient.episodeId ?? '',
      role: 'MEMBER',
    });

    expectError(
      await issue(workspaceOwner.token, workspaceId, recipient.email),
      'ALREADY_HAS_ROLE',
      409,
    );
    expect((await pendingOf(organization.id)).map(({ id }) => id)).toEqual([invitation.id]);
  });

  it('checks authority before the pending workspace: a workspace MEMBER of a pending workspace gets 403', async () => {
    const { owner, organization } = await ownedOrganization();
    const workspaceId = await workspaceIn(organization.id, owner.userId, 'PENDING_ACTIVATION');
    const member = await workspaceActorIn(workspaceId, organization.id, 'workspace member');

    expectError(await issue(member.token, workspaceId, fakeEmail(), 'MEMBER'), 'FORBIDDEN', 403);
  });

  it('checks the pending workspace before the role: a MEMBER invitation to a holder of the role gets 409 WORKSPACE_NOT_ACTIVE', async () => {
    const { owner, organization } = await ownedOrganization();
    const workspaceId = await workspaceIn(organization.id, owner.userId, 'PENDING_ACTIVATION');
    const holder = await workspaceActorIn(workspaceId, organization.id, 'workspace member');

    expectError(
      await issue(owner.token, workspaceId, holder.email, 'MEMBER'),
      'WORKSPACE_NOT_ACTIVE',
      409,
    );
  });

  it.each<[string, 'MEMBER' | 'OWNER']>([
    ['an active workspace MEMBER, invited as MEMBER', 'MEMBER'],
    ['an active workspace OWNER, invited as OWNER', 'OWNER'],
  ])(
    'refuses %s with 409 also while their organization episode is DEACTIVATED',
    async (_case, role) => {
      const { organization, workspaceId, owner } = await ownedWorkspace();
      const holder = await workspaceActorIn(
        workspaceId,
        organization.id,
        role === 'OWNER' ? 'deactivated in organization' : 'workspace member',
      );
      if (role === 'MEMBER') {
        await fixtureClient().query(
          "UPDATE organization_memberships SET status = 'DEACTIVATED', deactivated_at = now() WHERE id = $1",
          [holder.episodeId],
        );
      }
      const before = await organizationSnapshot(organization.id);

      expectError(
        await issue(owner.token, workspaceId, holder.email, role),
        'ALREADY_HAS_ROLE',
        409,
      );
      expect(await organizationSnapshot(organization.id)).toEqual(before);
    },
  );
});

describe('as at organization scope', () => {
  it('creates a second invitation for the same address with another role', async () => {
    const { organization, workspaceId, workspaceOwner, email, invitation } = await invited();

    const owned = expectInvitation(
      await issue(workspaceOwner.token, workspaceId, email, 'OWNER'),
      201,
    );

    expect(owned.id).not.toBe(invitation.id);
    expect((await pendingOf(organization.id)).map(({ role, status }) => [role, status])).toEqual([
      ['MEMBER', 'PENDING'],
      ['OWNER', 'PENDING'],
    ]);
    expect(await invitationJobsOf(organization.id)).toHaveLength(2);
  });

  it('answers a resend of the superseded invitation with 404', async () => {
    const { workspaceId, workspaceOwner, invitation } = await invited();
    expectInvitation(await resend(workspaceOwner.token, workspaceId, invitation.id), 201);

    expectError(await resend(workspaceOwner.token, workspaceId, invitation.id), 'NOT_FOUND', 404);
  });

  it('two concurrent issues for one address and role: the second waits on the organization row, then answers 200 with the same invitation', async () => {
    const { organization, workspaceId, workspaceOwner } = await ownedWorkspace();
    const email = fakeEmail();
    const barrier = useBarrier();
    const firstHolds = barrier.checkpoint('first holds the workspace row', 'afterLock', {
      label: 'invitation.create',
      level: 'workspace',
    });

    const first = issue(workspaceOwner.token, workspaceId, email).then((response) => response);
    await firstHolds.reached;
    const second = issue(workspaceOwner.token, workspaceId, email).then((response) => response);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.waitEventType).toBe('Lock');
    expect(wait.blockingPids).toEqual([await idleInTransactionPid()]);
    firstHolds.release();

    const created = expectInvitation(await first, 201);
    expect(expectInvitation(await second, 200)).toEqual(created);
    expect(await pendingOf(organization.id)).toEqual([
      expect.objectContaining({ id: created.id, status: 'PENDING' }),
    ]);
    expect(await invitationJobsOf(organization.id)).toHaveLength(1);
  });

  it.each<['cancel' | 'resend', 'cancel' | 'resend']>([
    ['cancel', 'resend'],
    ['resend', 'cancel'],
  ])(
    "%s raced with %s: the second waits, then answers 404, and the first one's state is committed",
    async (firstName, secondName) => {
      const { organization, workspaceId, workspaceOwner, invitation } = await invited();
      const commands = { cancel, resend };
      const barrier = useBarrier();
      const firstHolds = barrier.checkpoint('first holds the workspace row', 'afterLock', {
        label: `invitation.${firstName}`,
        level: 'workspace',
      });

      const first = commands[firstName](workspaceOwner.token, workspaceId, invitation.id).then(
        (response) => response,
      );
      await firstHolds.reached;
      const second = commands[secondName](workspaceOwner.token, workspaceId, invitation.id).then(
        (response) => response,
      );
      const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
      expect(wait.blockingPids).toEqual([await idleInTransactionPid()]);
      firstHolds.release();

      const won = expectInvitation(await first, firstName === 'cancel' ? 200 : 201);
      expectError(await second, 'NOT_FOUND', 404);
      const rows = await pendingOf(organization.id);
      if (firstName === 'cancel') {
        expect(rows).toEqual([expect.objectContaining({ id: invitation.id, status: 'CANCELLED' })]);
        expect(await invitationJobsOf(organization.id)).toHaveLength(1);
      } else {
        expect(rows).toEqual([
          expect.objectContaining({ id: invitation.id, status: 'SUPERSEDED' }),
          expect.objectContaining({ id: won.id, status: 'PENDING' }),
        ]);
        expect(await invitationJobsOf(organization.id)).toHaveLength(2);
      }
    },
  );

  it.each(['issue', 'cancel', 'resend'] as const)(
    "%s reads the Workspace Owner's authority under the organization lock: waits for a deactivation, then 403 and nothing written",
    async (route) => {
      const { organization, workspaceId, workspaceOwner, invitation } = await invited();
      const commands = {
        issue: () => issue(workspaceOwner.token, workspaceId, fakeEmail()),
        cancel: () => cancel(workspaceOwner.token, workspaceId, invitation.id),
        resend: () => resend(workspaceOwner.token, workspaceId, invitation.id),
      };
      const before = await organizationSnapshot(organization.id);
      const holder = await openClient();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [
          organization.id,
        ]);
        await holder.query(
          `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now(),
                  updated_at = now()
            WHERE id = $1`,
          [workspaceOwner.workspaceEpisodeId],
        );
        const pending = commands[route]().then((response) => response);
        const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
        expect(wait.waitEventType).toBe('Lock');
        await holder.query('COMMIT');
        expectError(await pending, 'FORBIDDEN', 403);
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        await holder.end();
      }
      const after = await organizationSnapshot(organization.id);
      // Only the deactivation committed by the holder differs.
      const invitationRows = (rows: unknown[]) => rows[5];
      expect(invitationRows(after)).toEqual(invitationRows(before));
      expect(await invitationJobsOf(organization.id)).toHaveLength(1);
    },
  );
});

describe('rate limits', () => {
  it('counts issue and resend at both scopes together: 30 invitation emails an hour, then 429', async () => {
    const { owner, organization, workspaceId } = await ownedWorkspace();
    const ids: string[] = [];
    for (let index = 0; index < 15; index += 1) {
      expectInvitation(
        await as(owner.token)
          .post(`/organizations/${organization.id}/invitations`)
          .send({ email: fakeEmail(), role: 'MEMBER' }),
        201,
      );
    }
    for (let index = 0; index < 10; index += 1) {
      ids.push(expectInvitation(await issue(owner.token, workspaceId, fakeEmail()), 201).id);
    }
    for (const id of ids.slice(0, 5)) {
      expectInvitation(await resend(owner.token, workspaceId, id), 201);
    }
    const before = await organizationSnapshot(organization.id);

    expectLimited(await issue(owner.token, workspaceId, fakeEmail()), 3600);
    expectLimited(await resend(owner.token, workspaceId, ids[5] ?? ''), 3600);
    expectLimited(
      await as(owner.token)
        .post(`/organizations/${organization.id}/invitations`)
        .send({ email: fakeEmail(), role: 'MEMBER' }),
      3600,
    );
    expect(await organizationSnapshot(organization.id)).toEqual(before);
    // Cancel counts against the governance writes, not against the emails.
    expectInvitation(await cancel(owner.token, workspaceId, ids[6] ?? ''), 200);
  });

  it('counts cancel together with the other governance writes', async () => {
    const { owner, organization, workspaceId, invitation } = await invited();
    for (let attempt = 0; attempt < 120; attempt += 1) {
      expect(
        (
          await as(owner.token)
            .patch(`/organizations/${organization.id}`)
            .send({ name: uniqueName() })
        ).status,
      ).toBe(200);
    }

    expectLimited(await cancel(owner.token, workspaceId, invitation.id), 3600);

    expect(await pendingOf(organization.id)).toEqual([
      expect.objectContaining({ id: invitation.id, status: 'PENDING' }),
    ]);
  });
});

it('never logs an email address, an organization or workspace name, a token or a cookie', () => {
  expectNoSecretLogged();
});
