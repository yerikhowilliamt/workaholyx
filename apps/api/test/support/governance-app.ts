// Shared setup of the governance e2e specs (organizations, memberships, invitations), on top of
// the account setup: verified accounts with a session, organizations created through the API,
// the other actors of an organization as row fixtures, and raw connections for fixtures and for
// a transaction a test holds open. Call setupGovernanceApp() once at the top of a spec.
//
//   setupGovernanceApp();
//   const { owner, organization } = await ownedOrganization();
//   const member = await actorIn(organization.id, 'deactivated');
//   expectError(await as(member.token).get(`/organizations/${organization.id}`), 'FORBIDDEN', 403);
import {
  type Invitation,
  invitationSchema,
  type Organization,
  organizationSchema,
  successEnvelopeSchema,
} from '@workaholyx/contracts';
import { Client } from 'pg';
import type { Response } from 'supertest';
import { parseEnvironment } from '../../src/common/config/config.module';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { deriveEmailedToken } from '../../src/common/tokens/emailed-tokens';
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
import { insertOrganizationMembership } from './fixtures';

export * from './accounts-app';

let fixtures: Client | undefined;

/** Starts the application as setupAccountsApp does and opens the fixture connection. */
export function setupGovernanceApp(): void {
  setupAccountsApp();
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
