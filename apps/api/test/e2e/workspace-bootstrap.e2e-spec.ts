// The workspace bootstrap through the API only (FR-06, AC-04, V-01): an Organization Owner creates
// a pending workspace without joining it, invites its first owner, and the acceptance activates
// it. The creator keeps no workspace episode and reads the workspace through the Organization
// Owner grant (FR-10).
import {
  accept,
  activeWorkspace,
  as,
  createdWorkspace,
  expectAcceptance,
  expectInvitation,
  expectWorkspace,
  ownedOrganization,
  setupGovernanceApp,
  testDb,
  tokenOfInvitation,
  verifiedAccount,
  workspaceEpisodesOf,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

async function activation(workspaceId: string) {
  const [row] = await testDb().prisma.$queryRaw<
    { status: string; activatedAt: Date | null; createdByUserId: string }[]
  >`
    SELECT status::text AS status, activated_at AS "activatedAt",
           created_by_user_id AS "createdByUserId"
      FROM workspaces WHERE id = ${workspaceId}::uuid`;
  return row;
}

it('creates, invites the first owner, accepts, and the workspace is active without the creator in it', async () => {
  const { owner: creator, organization } = await ownedOrganization();
  const pending = await createdWorkspace(creator.token, organization.id);
  expect(pending).toMatchObject({ status: 'PENDING_ACTIVATION', membership: null });
  expect(await activation(pending.id)).toEqual({
    status: 'PENDING_ACTIVATION',
    activatedAt: null,
    createdByUserId: creator.userId,
  });

  const first = await verifiedAccount();
  const invitation = expectInvitation(
    await as(creator.token)
      .post(`/workspaces/${pending.id}/invitations`)
      .send({ email: first.email, role: 'OWNER' }),
    201,
  );
  expect(
    expectAcceptance(await accept(first.token, await tokenOfInvitation(invitation.id))),
  ).toEqual({
    organizationId: organization.id,
    workspaceId: pending.id,
    role: 'OWNER',
    outcome: 'JOINED',
  });

  const stored = await activation(pending.id);
  expect(stored?.status).toBe('ACTIVE');
  expect(stored?.activatedAt).toBeInstanceOf(Date);
  expect(await workspaceEpisodesOf(creator.userId)).toEqual([]);
  expect(await workspaceEpisodesOf(first.userId)).toMatchObject([
    { workspaceId: pending.id, role: 'OWNER', status: 'ACTIVE', reviewerEligible: false },
  ]);

  const asCreator = expectWorkspace(await as(creator.token).get(`/workspaces/${pending.id}`), 200);
  expect(asCreator).toEqual({
    ...pending,
    status: 'ACTIVE',
    activatedAt: stored?.activatedAt?.toISOString(),
    membership: null,
  });
  expect(
    expectWorkspace(await as(first.token).get(`/workspaces/${pending.id}`), 200).membership,
  ).toEqual({ role: 'OWNER', status: 'ACTIVE', reviewerEligible: false });
});

it('gives the later specs an active workspace with an effective first owner', async () => {
  const { owner, organization, workspace, workspaceOwner, workspaceOwnerEpisodeId } =
    await activeWorkspace();
  expect(workspace).toMatchObject({
    organizationId: organization.id,
    status: 'ACTIVE',
    membership: null,
  });
  expect(await workspaceEpisodesOf(owner.userId)).toEqual([]);
  expect(await workspaceEpisodesOf(workspaceOwner.userId)).toMatchObject([
    { id: workspaceOwnerEpisodeId, workspaceId: workspace.id, role: 'OWNER', status: 'ACTIVE' },
  ]);
});
