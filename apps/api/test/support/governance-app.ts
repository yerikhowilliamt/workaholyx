// Shared setup of the governance and workspace e2e specs (organizations, memberships,
// invitations, workspaces), on top of the account setup: verified accounts with a session,
// organizations and workspaces created through the API, an active workspace bootstrapped through
// the invitation routes, workspaces and the other actors of an organization or a workspace as row
// fixtures, and raw connections for fixtures and for a transaction a test holds open. Call
// setupGovernanceApp() once at the top of a spec.
//
//   setupGovernanceApp();
//   const { owner, organization } = await ownedOrganization();
//   const member = await actorIn(organization.id, 'deactivated');
//   expectError(await as(member.token).get(`/organizations/${organization.id}`), 'FORBIDDEN', 403);
//   const before = await organizationSnapshot(organization.id);
//   const { workspace, workspaceOwner } = await activeWorkspace();
import {
  type AdministeredMember,
  administeredMemberSchema,
  type AdministeredWorkspaceMember,
  administeredWorkspaceMemberSchema,
  type Board,
  boardSchema,
  type Invitation,
  type InvitationAcceptance,
  invitationAcceptanceSchema,
  invitationSchema,
  type Organization,
  organizationSchema,
  successEnvelopeSchema,
  type WorkspaceDetail,
  workspaceDetailSchema,
} from '@workaholyx/contracts';
import { Client } from 'pg';
import type { Response } from 'supertest';
import { parseEnvironment } from '../../src/common/config/config.module';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import {
  deriveCurrentEmailedToken,
  deriveEmailedToken,
  tokenVerifier,
} from '../../src/common/tokens/emailed-tokens';
import {
  type Account,
  api,
  cookie,
  recordSecret,
  setupAccountsApp,
  testDb,
  verifiedAccount,
  verifierOf,
} from './accounts-app';
import {
  insertOrganizationMembership,
  insertWorkspace,
  insertWorkspaceMembership,
} from './fixtures';

export * from './accounts-app';

let fixtures: Client | undefined;

/** Starts the application as setupAccountsApp does, with its options, and opens the fixture connection. */
export function setupGovernanceApp(options?: Parameters<typeof setupAccountsApp>[0]): void {
  setupAccountsApp(options);
  beforeAll(async () => {
    fixtures = await openClient();
  });
  afterAll(async () => {
    await fixtures?.end();
    fixtures = undefined;
  });
}

/** A new raw connection to this worker's database; the caller ends it. */
export async function openClient(): Promise<Client> {
  const client = new Client({
    connectionString: testDb().url,
    application_name: 'workaholyx-governance-test',
  });
  await client.connect();
  return client;
}

/** The connection the row fixtures write through. */
export function fixtureClient(): Client {
  if (fixtures === undefined) throw new Error('Call setupGovernanceApp() first.');
  return fixtures;
}

/** Requests with the session cookie of `token`. */
export function as(token: string) {
  return {
    get: (path: string) => api().get(path).set('Cookie', cookie(token)),
    post: (path: string) => api().post(path).set('Cookie', cookie(token)),
    patch: (path: string) => api().patch(path).set('Cookie', cookie(token)),
  };
}

/** A name no other test uses, recorded as a value no log line may hold (expectNoSecretLogged). */
export const uniqueName = (): string => recordSecret(`Organization ${uuidv7()}`);

/** A description no other test uses, recorded as a value no log line may hold. */
export const uniqueDescription = (): string => recordSecret(`Description ${uuidv7()}`);

const organizationEnvelope = successEnvelopeSchema(organizationSchema);

/** The organization of a successful response, after checking the envelope against the contract. */
export function expectOrganization(response: Response, status: 200 | 201): Organization {
  expect(response.status).toBe(status);
  const body = organizationEnvelope.parse(response.body);
  expect(body).toMatchObject({ errors: null, code: 'OK', status });
  return body.data;
}

export interface OwnedOrganization {
  readonly owner: Account;
  readonly organization: Organization;
}

/** A verified account that created an organization through the API: its active OWNER. */
export async function ownedOrganization(name: string = uniqueName()): Promise<OwnedOrganization> {
  const owner = await verifiedAccount();
  const organization = expectOrganization(
    await as(owner.token).post('/organizations').send({ name }),
    201,
  );
  return { owner, organization };
}

/**
 * The states a caller can be in towards an organization: no episode, an ENDED one only, a
 * DEACTIVATED one, an active MEMBER, an active OWNER.
 */
export type ActorState = 'none' | 'ended' | 'deactivated' | 'member' | 'owner';
export const ACTOR_STATES: readonly ActorState[] = [
  'none',
  'ended',
  'deactivated',
  'member',
  'owner',
];

export interface Actor extends Account {
  /** The episode in the organization, or null for `none`. */
  readonly episodeId: string | null;
}

const PAST = new Date('2026-11-01T00:00:00.000Z');

/** A verified account in `state` towards the organization, its episode inserted as a fixture. */
export async function actorIn(organizationId: string, state: ActorState): Promise<Actor> {
  const created = await verifiedAccount();
  if (state === 'none') return { ...created, episodeId: null };
  const episodeId = await insertOrganizationMembership(fixtureClient(), {
    organizationId,
    userId: created.userId,
    // An ended or deactivated episode is an OWNER one: the role must not make up for the status.
    role: state === 'member' ? 'MEMBER' : 'OWNER',
    status: state === 'ended' ? 'ENDED' : state === 'deactivated' ? 'DEACTIVATED' : 'ACTIVE',
    endReason: state === 'ended' ? 'REMOVED' : null,
    endedAt: state === 'ended' ? PAST : null,
    deactivatedAt: state === 'deactivated' ? PAST : null,
  });
  return { ...created, episodeId };
}

/**
 * A workspace of the organization inserted as a fixture, created by `createdByUserId`, who gets
 * no workspace episode from it (FR-06). An ACTIVE one has `activatedAt`. It gets the six status
 * labels a workspace created through the API starts with, which the workspace read returns.
 */
export async function workspaceIn(
  organizationId: string,
  createdByUserId: string,
  status: 'ACTIVE' | 'PENDING_ACTIVATION' = 'ACTIVE',
): Promise<string> {
  const workspaceId = await insertWorkspace(fixtureClient(), {
    organizationId,
    createdByUserId,
    name: recordSecret(`Workspace ${uuidv7()}`),
    status,
    activatedAt: status === 'ACTIVE' ? PAST : null,
  });
  await fixtureClient().query(
    `INSERT INTO workspace_status_labels (workspace_id, status, display_name)
     VALUES ($1, 'TO_DO', 'To Do'), ($1, 'IN_PROGRESS', 'In Progress'),
            ($1, 'AWAITING_REVIEW', 'Awaiting Review'), ($1, 'IN_REVIEW', 'In Review'),
            ($1, 'DONE', 'Done'), ($1, 'CANCELLED', 'Cancelled')`,
    [workspaceId],
  );
  return workspaceId;
}

/**
 * The caller states of the workspace authorization tests: no current organization episode; an
 * organization member without a workspace episode; a DEACTIVATED organization episode without a
 * workspace episode; an organization member whose workspace episode ENDED; a workspace episode
 * DEACTIVATED in the workspace or in the organization; an effective workspace member; an
 * effective Workspace Owner; an active Organization Owner without a workspace episode; the
 * Workspace Owner of another workspace of the organization only.
 */
export type WorkspaceActorState =
  | 'none'
  | 'organization member'
  | 'deactivated organization member'
  | 'ended in workspace'
  | 'deactivated in workspace'
  | 'deactivated in organization'
  | 'workspace member'
  | 'workspace owner'
  | 'organization owner'
  | 'other workspace owner';
export const WORKSPACE_ACTOR_STATES: readonly WorkspaceActorState[] = [
  'none',
  'organization member',
  'deactivated organization member',
  'ended in workspace',
  'deactivated in workspace',
  'deactivated in organization',
  'workspace member',
  'workspace owner',
  'organization owner',
  'other workspace owner',
];

export interface WorkspaceActor extends Actor {
  /** The current episode in the workspace, or null. */
  readonly workspaceEpisodeId: string | null;
}

/**
 * A verified account in `state` towards the workspace, its episodes inserted as fixtures. A
 * DEACTIVATED episode, in the workspace or in the organization, is an OWNER one, so the role
 * cannot make up for the status.
 */
export async function workspaceActorIn(
  workspaceId: string,
  organizationId: string,
  state: WorkspaceActorState,
): Promise<WorkspaceActor> {
  if (state === 'none')
    return { ...(await actorIn(organizationId, 'none')), workspaceEpisodeId: null };
  if (state === 'organization owner') {
    return { ...(await actorIn(organizationId, 'owner')), workspaceEpisodeId: null };
  }
  const created = await verifiedAccount();
  const deactivatedInOrganization =
    state === 'deactivated in organization' || state === 'deactivated organization member';
  const episodeId = await insertOrganizationMembership(fixtureClient(), {
    organizationId,
    userId: created.userId,
    // A DEACTIVATED organization episode is an OWNER one: the role must not make up for the status.
    role: deactivatedInOrganization ? 'OWNER' : 'MEMBER',
    status: deactivatedInOrganization ? 'DEACTIVATED' : 'ACTIVE',
    deactivatedAt: deactivatedInOrganization ? PAST : null,
  });
  if (state === 'organization member' || state === 'deactivated organization member') {
    return { ...created, episodeId, workspaceEpisodeId: null };
  }
  const workspaceEpisodeId = await insertWorkspaceMembership(fixtureClient(), {
    workspaceId:
      state === 'other workspace owner'
        ? await workspaceIn(organizationId, created.userId)
        : workspaceId,
    organizationId,
    userId: created.userId,
    organizationMembershipId: episodeId,
    role: state === 'workspace member' ? 'MEMBER' : 'OWNER',
    status:
      state === 'deactivated in workspace'
        ? 'DEACTIVATED'
        : state === 'ended in workspace'
          ? 'ENDED'
          : 'ACTIVE',
    deactivatedAt: state === 'deactivated in workspace' ? PAST : null,
    endReason: state === 'ended in workspace' ? 'REMOVED' : null,
    endedAt: state === 'ended in workspace' ? PAST : null,
  });
  return {
    ...created,
    episodeId,
    workspaceEpisodeId:
      state === 'other workspace owner' || state === 'ended in workspace'
        ? null
        : workspaceEpisodeId,
  };
}

const invitationEnvelope = successEnvelopeSchema(invitationSchema);

/** The invitation of a successful response, after checking the envelope against the contract. */
export function expectInvitation(response: Response, status: 200 | 201): Invitation {
  expect(response.status).toBe(status);
  const body = invitationEnvelope.parse(response.body);
  expect(body).toMatchObject({ errors: null, code: 'OK', status });
  return body.data;
}

/** An invitation row as committed, with its times compared in the database. */
export interface InvitationRow {
  readonly id: string;
  readonly email: string;
  readonly role: string;
  readonly status: string;
  readonly workspaceId: string | null;
  readonly inviterUserId: string;
  readonly replacesInvitationId: string | null;
  readonly keyVersion: number;
  /** Whether the stored verifier is the SHA-256 of the token derived from the row. */
  readonly verifierMatches: boolean;
  readonly expiresAt: Date;
  /** `expires_at - created_at`, in seconds. */
  readonly lifetimeSeconds: number;
  readonly closed: boolean;
}

/** The invitations of an organization, oldest first. Each derived token is recorded as a secret. */
export async function invitationsOf(organizationId: string): Promise<InvitationRow[]> {
  const rows = await testDb().prisma.$queryRaw<
    (Omit<InvitationRow, 'verifierMatches'> & {
      verifier: Uint8Array;
    })[]
  >`
    SELECT id, email::text AS email, role::text AS role, status::text AS status,
           workspace_id AS "workspaceId", inviter_user_id AS "inviterUserId",
           replaces_invitation_id AS "replacesInvitationId", token_key_version AS "keyVersion",
           token_verifier AS verifier, expires_at AS "expiresAt",
           extract(epoch FROM expires_at - created_at)::int AS "lifetimeSeconds",
           closed_at IS NOT NULL AS closed
      FROM invitations WHERE organization_id = ${organizationId}::uuid
     ORDER BY created_at, id`;
  return rows.map(({ verifier, ...row }) => ({
    ...row,
    verifierMatches: Buffer.from(verifier).equals(verifierOf(invitationToken(row))),
  }));
}

/** The token derived from an invitation row with its key version, recorded as a secret. */
export function invitationToken(row: { readonly id: string; readonly keyVersion: number }): string {
  const keys = parseEnvironment(process.env).emailedTokenKeys;
  return recordSecret(deriveEmailedToken(keys, row.keyVersion, 'INVITATION', row.id));
}

export interface InvitationJob {
  readonly payload: unknown;
  readonly idempotencyKey: string;
  readonly maxAttempts: number;
}

/** The SEND_EMAIL jobs of an organization's invitations, in invitation order. */
export async function invitationJobsOf(organizationId: string): Promise<InvitationJob[]> {
  return testDb().prisma.$queryRaw<InvitationJob[]>`
    SELECT j.payload, j.idempotency_key AS "idempotencyKey", j.max_attempts AS "maxAttempts"
      FROM jobs j JOIN invitations i ON i.id = (j.payload ->> 'invitationId')::uuid
     WHERE j.type = 'SEND_EMAIL' AND i.organization_id = ${organizationId}::uuid
     ORDER BY i.created_at, i.id`;
}

/** `POST /invitations/accept` with the session of `sessionToken`. */
export const accept = (sessionToken: string, invitationToken: string) =>
  as(sessionToken).post('/invitations/accept').send({ token: invitationToken });

const acceptanceEnvelope = successEnvelopeSchema(invitationAcceptanceSchema);

/** The acceptance of a 200 response, after checking the envelope against the contract. */
export function expectAcceptance(response: Response): InvitationAcceptance {
  expect(response.status).toBe(200);
  const body = acceptanceEnvelope.parse(response.body);
  expect(body).toMatchObject({ errors: null, code: 'OK', status: 200 });
  return body.data;
}

/** The token of a stored invitation, derived with its key version, recorded as a secret. */
export async function tokenOfInvitation(invitationId: string): Promise<string> {
  const [row] = await testDb().prisma.$queryRaw<{ id: string; keyVersion: number }[]>`
    SELECT id, token_key_version AS "keyVersion" FROM invitations WHERE id = ${invitationId}::uuid`;
  if (row === undefined) throw new Error('No such invitation.');
  return invitationToken(row);
}

/**
 * Gives an invitation inserted as a fixture (whose verifier is random) the verifier of its derived
 * token with the current key, and returns that token, recorded as a secret.
 */
export async function giveDerivedToken(invitationId: string): Promise<string> {
  const keys = parseEnvironment(process.env).emailedTokenKeys;
  const { version, token } = deriveCurrentEmailedToken(keys, 'INVITATION', invitationId);
  await fixtureClient().query(
    'UPDATE invitations SET token_verifier = $1, token_key_version = $2 WHERE id = $3',
    [tokenVerifier(token), version, invitationId],
  );
  return recordSecret(token);
}

/** An organization membership episode as committed. */
export interface EpisodeRow {
  readonly id: string;
  readonly role: string;
  readonly status: string;
  readonly endReason: string | null;
  readonly acceptedInvitationId: string | null;
  readonly joinedAt: Date;
  readonly deactivatedAt: Date | null;
  readonly endedAt: Date | null;
}

/** Every organization episode of the user in the organization, oldest first. */
export function episodesOf(organizationId: string, userId: string): Promise<EpisodeRow[]> {
  return testDb().prisma.$queryRaw<EpisodeRow[]>`
    SELECT id, role::text AS role, status::text AS status, end_reason::text AS "endReason",
           accepted_invitation_id AS "acceptedInvitationId", joined_at AS "joinedAt",
           deactivated_at AS "deactivatedAt", ended_at AS "endedAt"
      FROM organization_memberships
     WHERE organization_id = ${organizationId}::uuid AND user_id = ${userId}::uuid
     ORDER BY created_at, id`;
}

/** A membership event as committed. */
export interface MembershipEventRow {
  readonly eventType: string;
  readonly actorUserId: string;
  readonly invitationId: string | null;
}

/** The events of an organization episode, oldest first. */
export function eventsOf(organizationMembershipId: string): Promise<MembershipEventRow[]> {
  return testDb().prisma.$queryRaw<MembershipEventRow[]>`
    SELECT event_type::text AS "eventType", actor_user_id AS "actorUserId",
           invitation_id AS "invitationId"
      FROM membership_events
     WHERE organization_membership_id = ${organizationMembershipId}::uuid
     ORDER BY occurred_at, id`;
}

/** The events of a workspace episode, oldest first. */
export function workspaceEventsOf(workspaceMembershipId: string): Promise<MembershipEventRow[]> {
  return testDb().prisma.$queryRaw<MembershipEventRow[]>`
    SELECT event_type::text AS "eventType", actor_user_id AS "actorUserId",
           invitation_id AS "invitationId"
      FROM membership_events
     WHERE workspace_membership_id = ${workspaceMembershipId}::uuid
     ORDER BY occurred_at, id`;
}

/** A workspace membership episode as committed. */
export interface WorkspaceEpisodeRow {
  readonly id: string;
  readonly workspaceId: string;
  readonly organizationId: string;
  readonly role: string;
  readonly reviewerEligible: boolean;
  readonly status: string;
  readonly endReason: string | null;
  readonly deactivatedAt: Date | null;
  readonly endedAt: Date | null;
}

/** Every workspace episode of the user, in any organization, in ID order. */
export function workspaceEpisodesOf(userId: string): Promise<WorkspaceEpisodeRow[]> {
  return testDb().prisma.$queryRaw<WorkspaceEpisodeRow[]>`
    SELECT id, workspace_id AS "workspaceId", organization_id AS "organizationId",
           role::text AS role, reviewer_eligible AS "reviewerEligible", status::text AS status,
           end_reason::text AS "endReason", deactivated_at AS "deactivatedAt",
           ended_at AS "endedAt"
      FROM workspace_memberships WHERE user_id = ${userId}::uuid
     ORDER BY id`;
}

/**
 * The organization's governance rows as JSON, in a fixed order: the organization, its
 * workspaces, both kinds of episode, their events and its invitations. Two snapshots are equal
 * only if no such row changed. Jobs are not included: an invitation's email job is read with
 * invitationJobsOf.
 */
export async function organizationSnapshot(organizationId: string): Promise<unknown[]> {
  const [row] = await testDb().prisma.$queryRaw<{ rows: unknown[] }[]>`
    SELECT jsonb_build_array(
      (SELECT jsonb_agg(to_jsonb(o)) FROM organizations o WHERE o.id = ${organizationId}::uuid),
      (SELECT jsonb_agg(to_jsonb(w) ORDER BY w.id) FROM workspaces w
        WHERE w.organization_id = ${organizationId}::uuid),
      (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.id) FROM organization_memberships m
        WHERE m.organization_id = ${organizationId}::uuid),
      (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.id) FROM workspace_memberships m
        WHERE m.organization_id = ${organizationId}::uuid),
      (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM membership_events e
        WHERE e.organization_membership_id IN (SELECT id FROM organization_memberships
                                                WHERE organization_id = ${organizationId}::uuid)
           OR e.workspace_membership_id IN (SELECT id FROM workspace_memberships
                                             WHERE organization_id = ${organizationId}::uuid)),
      (SELECT jsonb_agg(to_jsonb(i) ORDER BY i.id) FROM invitations i
        WHERE i.organization_id = ${organizationId}::uuid)
    ) AS rows`;
  if (row === undefined) throw new Error('No snapshot.');
  return row.rows;
}

const memberEnvelope = successEnvelopeSchema(administeredMemberSchema);

/** The member of a 200 administration answer, after checking the envelope against the contract. */
export function expectMember(response: Response): AdministeredMember {
  expect(response.status).toBe(200);
  const body = memberEnvelope.parse(response.body);
  expect(body).toMatchObject({ errors: null, code: 'OK', status: 200 });
  return body.data;
}

const workspaceMemberEnvelope = successEnvelopeSchema(administeredWorkspaceMemberSchema);

/** The member of a 200 workspace administration answer, checked against the contract. */
export function expectWorkspaceMember(response: Response): AdministeredWorkspaceMember {
  expect(response.status).toBe(200);
  const body = workspaceMemberEnvelope.parse(response.body);
  expect(body).toMatchObject({ errors: null, code: 'OK', status: 200 });
  return body.data;
}

const workspaceEnvelope = successEnvelopeSchema(workspaceDetailSchema);

/** The workspace of a successful response, after checking the envelope against the contract. */
export function expectWorkspace(response: Response, status: 200 | 201): WorkspaceDetail {
  expect(response.status).toBe(status);
  const body = workspaceEnvelope.parse(response.body);
  expect(body).toMatchObject({ errors: null, code: 'OK', status });
  return body.data;
}

/** A workspace name no other test uses, recorded as a value no log line may hold. */
export const uniqueWorkspaceName = (): string => recordSecret(`Workspace ${uuidv7()}`);

/**
 * A PENDING_ACTIVATION workspace created through the API by `token`, an active Organization
 * Owner of the organization. `body` adds to or replaces the generated name.
 */
export async function createdWorkspace(
  token: string,
  organizationId: string,
  body: Record<string, unknown> = {},
): Promise<WorkspaceDetail> {
  return expectWorkspace(
    await as(token)
      .post(`/organizations/${organizationId}/workspaces`)
      .send({ name: uniqueWorkspaceName(), ...body }),
    201,
  );
}

export interface ActiveWorkspace extends OwnedOrganization {
  /** The workspace as its Organization Owner reads it after activation. */
  readonly workspace: WorkspaceDetail;
  /** The first Workspace Owner, an effective one, who joined by accepting the invitation. */
  readonly workspaceOwner: Account;
  /** The first Workspace Owner's workspace episode. */
  readonly workspaceOwnerEpisodeId: string;
}

/**
 * An ACTIVE workspace bootstrapped through the API only (FR-06, AC-04): an organization's owner
 * creates it, invites a new account as its first OWNER and that account accepts. The creator
 * keeps no workspace episode.
 */
export async function activeWorkspace(): Promise<ActiveWorkspace> {
  const { owner, organization } = await ownedOrganization();
  const pending = await createdWorkspace(owner.token, organization.id);
  const workspaceOwner = await verifiedAccount();
  const invitation = expectInvitation(
    await as(owner.token)
      .post(`/workspaces/${pending.id}/invitations`)
      .send({ email: workspaceOwner.email, role: 'OWNER' }),
    201,
  );
  expectAcceptance(await accept(workspaceOwner.token, await tokenOfInvitation(invitation.id)));
  const [episode] = await workspaceEpisodesOf(workspaceOwner.userId);
  if (episode === undefined) throw new Error('The acceptance created no workspace episode.');
  const workspace = expectWorkspace(await as(owner.token).get(`/workspaces/${pending.id}`), 200);
  return { owner, organization, workspace, workspaceOwner, workspaceOwnerEpisodeId: episode.id };
}

export interface OwnedWorkspace {
  readonly organizationId: string;
  readonly workspaceId: string;
  /** The organization's owner, who created the workspace and holds no workspace episode. */
  readonly organizationOwner: Account;
  /** An effective Workspace Owner, inserted as a fixture. */
  readonly owner: WorkspaceActor;
}

/**
 * An ACTIVE fixture workspace (review required, UTC) with an effective Workspace Owner: quicker
 * than activeWorkspace, for a spec whose subject is not the bootstrap.
 */
export async function ownedWorkspace(): Promise<OwnedWorkspace> {
  const { owner, organization } = await ownedOrganization();
  const workspaceId = await workspaceIn(organization.id, owner.userId);
  return {
    organizationId: organization.id,
    workspaceId,
    organizationOwner: owner,
    owner: await workspaceActorIn(workspaceId, organization.id, 'workspace owner'),
  };
}

/** A board name no other test uses, recorded as a value no log line may hold. */
export const uniqueBoardName = (): string => recordSecret(`Board ${uuidv7()}`);

const boardEnvelope = successEnvelopeSchema(boardSchema);

/** The board of a successful response, after checking the envelope against the contract. */
export function expectBoard(response: Response, status: 200 | 201): Board {
  expect(response.status).toBe(status);
  const body = boardEnvelope.parse(response.body);
  expect(body).toMatchObject({ errors: null, code: 'OK', status });
  return body.data;
}
