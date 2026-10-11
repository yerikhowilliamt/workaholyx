// B1.4 invitations and membership events (ERD §2.2, §3.2 items 12-14 and 17-19, §3.7, §5.1, §5.2)
// on real PostgreSQL: Invitation and MembershipEvent. Every object has one write PostgreSQL must
// reject (SQLSTATE plus constraint name) and one it must accept. Rows are inserted with raw SQL;
// the catalog readers prove what a rejected write cannot (nullability, citext, the index
// expression and predicate, foreign key delete action). The membership episodes are in
// memberships.int-spec.ts.
import { randomBytes } from 'node:crypto';
import { uuidv7 } from '../../../src/common/ids/uuidv7';
import {
  insertInvitation,
  insertMembershipEvent,
  insertOrganization,
  insertOrganizationMembership,
  insertUser,
  insertWorkspace,
  insertWorkspaceMembership,
} from '../../support/fixtures';
import { openSchemaSession, type SchemaSession } from '../../support/schema';
import { connectTestDatabase, type TestDatabase } from '../database';

jest.setTimeout(30_000);

const UNIQUE_VIOLATION = '23505';
const CHECK_VIOLATION = '23514';
const FOREIGN_KEY_VIOLATION = '23503';
// ON DELETE RESTRICT raises restrict_violation; NO ACTION would raise 23503 at statement end.
const RESTRICT_VIOLATION = '23001';
const INVALID_TEXT = '22P02';
const NIL_UUID = '00000000-0000-0000-0000-000000000000';
const PENDING_INDEX = 'invitations_pending_scope_email_role_key';
const WORKSPACE_FK = 'invitations_workspace_id_organization_id_fkey';

let db: TestDatabase;
let schema: SchemaSession;

beforeAll(async () => {
  db = await connectTestDatabase();
  schema = await openSchemaSession(db);
});

afterAll(async () => {
  await schema.close();
  await db.disconnect();
});

beforeEach(async () => {
  await db.reset();
});

type Statement = [sql: string, params: unknown[]];

const INSERT_INVITATION = `INSERT INTO invitations (id, organization_id, workspace_id, email, role,
    inviter_user_id, token_verifier, token_key_version, status, expires_at,
    replaces_invitation_id, accepted_by_user_id, accepted_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8, now() + interval '7 days', $9, $10, $11)`;
const INSERT_EVENT = `INSERT INTO membership_events (id, organization_membership_id,
    workspace_membership_id, actor_user_id, event_type, invitation_id, occurred_at)
  VALUES ($1, $2, $3, $4, $5, $6, now())`;

async function accepts([sql, params]: Statement): Promise<string> {
  const result = await schema.client.query(sql, params);
  expect(result.rowCount).toBe(1);
  const id = params[0];
  if (typeof id !== 'string') throw new Error('the first parameter of a statement is its ID');
  return id;
}

async function scalar(sql: string, params: unknown[]): Promise<string | undefined> {
  const result = await schema.client.query<Record<string, string>>(sql, params);
  const row = result.rows[0];
  return row === undefined ? undefined : Object.values(row)[0];
}

interface InvitationOptions {
  organizationId?: string;
  workspaceId?: string | null;
  email?: string;
  role?: string;
  status?: string;
  tokenVerifier?: Buffer;
  replacesInvitationId?: string | null;
  acceptedByUserId?: string | null;
  acceptedAt?: Date | null;
}

/** A statement that inserts one invitation; an absent organization is a new one. */
async function invitation(options: InvitationOptions = {}): Promise<Statement> {
  return [
    INSERT_INVITATION,
    [
      uuidv7(),
      options.organizationId ?? (await insertOrganization(schema.client)),
      options.workspaceId ?? null,
      options.email ?? `invitee-${uuidv7()}@example.test`,
      options.role ?? 'MEMBER',
      await insertUser(schema.client),
      options.tokenVerifier ?? randomBytes(32),
      options.status ?? 'PENDING',
      options.replacesInvitationId ?? null,
      options.acceptedByUserId ?? null,
      options.acceptedAt ?? null,
    ],
  ];
}

interface EventOptions {
  organizationMembershipId?: string | null;
  workspaceMembershipId?: string | null;
  eventType?: string;
  invitationId?: string | null;
}

async function event(options: EventOptions = {}): Promise<Statement> {
  return [
    INSERT_EVENT,
    [
      uuidv7(),
      options.organizationMembershipId === undefined
        ? await insertOrganizationMembership(schema.client)
        : options.organizationMembershipId,
      options.workspaceMembershipId ?? null,
      await insertUser(schema.client),
      options.eventType ?? 'JOINED',
      options.invitationId ?? null,
    ],
  ];
}

describe('Invitation column shape (ERD §2.2)', () => {
  it('has the nullable columns the ERD leaves unconstrained and no others', async () => {
    const nullable = (await schema.columns('invitations'))
      .filter((column) => column.nullable)
      .map((column) => column.name)
      .sort();
    expect(nullable).toEqual([
      'accepted_at',
      'accepted_by_user_id',
      'closed_at',
      'replaces_invitation_id',
      'workspace_id',
    ]);
  });

  it('stores the email as citext, the token key version as smallint and uses the enum types', async () => {
    const columns = await schema.columns('invitations');
    const column = (name: string) => columns.find((candidate) => candidate.name === name);
    expect(column('email')).toMatchObject({ type: 'citext', nullable: false });
    expect(column('token_verifier')).toMatchObject({ type: 'bytea', nullable: false });
    expect(column('token_key_version')).toMatchObject({ type: 'smallint', nullable: false });
    expect(column('role')).toMatchObject({ type: 'role', default: null });
    expect(column('status')).toMatchObject({ type: 'invitation_status', default: null });
  });
});

describe('Enumerations (ERD §2.8)', () => {
  it('has the InvitationStatus values in ERD order and rejects another value', async () => {
    expect(await schema.enumValues('invitation_status')).toEqual([
      'PENDING',
      'ACCEPTED',
      'CANCELLED',
      'SUPERSEDED',
      'INVALIDATED',
      'EXPIRED',
    ]);
    await schema.expectViolation(...(await invitation({ status: 'BOGUS' })), {
      code: INVALID_TEXT,
      message: 'invalid input value for enum invitation_status: "BOGUS"',
    });
  });

  it('has the MembershipEventType values in ERD order and rejects another value', async () => {
    expect(await schema.enumValues('membership_event_type')).toEqual([
      'JOINED',
      'PROMOTED_TO_OWNER',
      'DEACTIVATED',
      'REACTIVATED',
      'REMOVED',
      'LEFT',
      'ENDED_BY_ORGANIZATION',
      'REVIEWER_GRANTED',
      'REVIEWER_REVOKED',
    ]);
    await schema.expectViolation(...(await event({ eventType: 'BOGUS' })), {
      code: INVALID_TEXT,
      message: 'invalid input value for enum membership_event_type: "BOGUS"',
    });
  });
});

describe('Invitation composite foreign key (workspaceId, organizationId) (ERD §2.2, §1.2, §3.2 item 13)', () => {
  it('declares the key with the columns and target of the ERD', async () => {
    const found = (await schema.constraints('invitations')).filter(
      (constraint) => constraint.name === WORKSPACE_FK,
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      contype: 'f',
      columns: ['workspace_id', 'organization_id'],
      referencesTable: 'workspaces',
      deleteAction: 'r',
    });
  });

  it('accepts a workspace invitation for a workspace of its own organization', async () => {
    const organizationId = await insertOrganization(schema.client);
    const workspaceId = await insertWorkspace(schema.client, { organizationId });
    await accepts(await invitation({ organizationId, workspaceId }));
  });

  it('rejects a workspace invitation for a workspace of another organization', async () => {
    const organizationId = await insertOrganization(schema.client);
    const foreignWorkspaceId = await insertWorkspace(schema.client);
    await schema.expectViolation(
      ...(await invitation({ organizationId, workspaceId: foreignWorkspaceId })),
      { code: FOREIGN_KEY_VIOLATION, constraint: WORKSPACE_FK },
    );
  });

  it('accepts an organization invitation with no workspace', async () => {
    const organizationId = await insertOrganization(schema.client);
    await accepts(await invitation({ organizationId, workspaceId: null }));
  });

  it('rejects an organization and a workspace that do not exist', async () => {
    await schema.expectViolation(...(await invitation({ organizationId: uuidv7() })), {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'invitations_organization_id_fkey',
    });
    const organizationId = await insertOrganization(schema.client);
    await schema.expectViolation(...(await invitation({ organizationId, workspaceId: uuidv7() })), {
      code: FOREIGN_KEY_VIOLATION,
      constraint: WORKSPACE_FK,
    });
  });
});

describe('One pending invitation per email, scope and role (ERD §5.2, D-19)', () => {
  it('is a partial unique index over the scope expression, the email and the role', async () => {
    const found = (await schema.indexes('invitations')).filter(
      (index) => index.name === PENDING_INDEX,
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      unique: true,
      primary: false,
      hasExpressions: true,
      keys: ['organization_id', `COALESCE(workspace_id, '${NIL_UUID}'::uuid)`, 'email', 'role'],
      predicate: "(status = 'PENDING'::invitation_status)",
    });
  });

  it('rejects two pending organization invitations with the same email and role', async () => {
    const organizationId = await insertOrganization(schema.client);
    await accepts(await invitation({ organizationId, email: 'ann@example.test' }));
    // Both have no workspace: only the COALESCE makes two NULLs collide.
    await schema.expectViolation(
      ...(await invitation({ organizationId, email: 'ann@example.test' })),
      {
        code: UNIQUE_VIOLATION,
        constraint: PENDING_INDEX,
      },
    );
  });

  it('rejects the second one when the email differs only in case (citext)', async () => {
    const organizationId = await insertOrganization(schema.client);
    await accepts(await invitation({ organizationId, email: 'Ann.Lee@Example.test' }));
    await schema.expectViolation(
      ...(await invitation({ organizationId, email: 'ann.lee@EXAMPLE.TEST' })),
      { code: UNIQUE_VIOLATION, constraint: PENDING_INDEX },
    );
    expect(await scalar('SELECT count(*) FROM invitations', [])).toBe('1');
  });

  it.each(['EXPIRED', 'ACCEPTED', 'CANCELLED', 'SUPERSEDED', 'INVALIDATED'])(
    'accepts a second pending invitation after the first is %s',
    async (status) => {
      const organizationId = await insertOrganization(schema.client);
      const closed =
        status === 'ACCEPTED'
          ? { acceptedByUserId: await insertUser(schema.client), acceptedAt: new Date() }
          : {};
      await accepts(
        await invitation({ organizationId, email: 'Ann@Example.test', status, ...closed }),
      );
      await accepts(await invitation({ organizationId, email: 'ann@example.test' }));
      // The new one is the pending one now.
      await schema.expectViolation(
        ...(await invitation({ organizationId, email: 'ann@example.test' })),
        {
          code: UNIQUE_VIOLATION,
          constraint: PENDING_INDEX,
        },
      );
    },
  );

  it('accepts any number of non-pending invitations for one email, scope and role', async () => {
    const organizationId = await insertOrganization(schema.client);
    for (const status of ['EXPIRED', 'EXPIRED', 'CANCELLED']) {
      await accepts(await invitation({ organizationId, email: 'ann@example.test', status }));
    }
  });

  it('accepts a pending invitation for another role, another email or another organization', async () => {
    const organizationId = await insertOrganization(schema.client);
    await accepts(await invitation({ organizationId, email: 'ann@example.test', role: 'MEMBER' }));
    await accepts(await invitation({ organizationId, email: 'ann@example.test', role: 'OWNER' }));
    await accepts(await invitation({ organizationId, email: 'bob@example.test', role: 'MEMBER' }));
    await accepts(await invitation({ email: 'ann@example.test', role: 'MEMBER' }));
  });

  it('keeps the scopes apart: organization and each workspace are separate', async () => {
    const organizationId = await insertOrganization(schema.client);
    const first = await insertWorkspace(schema.client, { organizationId });
    const second = await insertWorkspace(schema.client, { organizationId });
    const email = 'ann@example.test';
    await accepts(await invitation({ organizationId, email }));
    await accepts(await invitation({ organizationId, workspaceId: first, email }));
    await accepts(await invitation({ organizationId, workspaceId: second, email }));
    // A second pending invitation in an occupied workspace scope collides, with the same key.
    await schema.expectViolation(
      ...(await invitation({ organizationId, workspaceId: first, email: 'ANN@example.test' })),
      { code: UNIQUE_VIOLATION, constraint: PENDING_INDEX },
    );
  });

  it('rejects an update that makes a second invitation pending, and accepts it once the first closed', async () => {
    const organizationId = await insertOrganization(schema.client);
    const first = await accepts(await invitation({ organizationId, email: 'ann@example.test' }));
    const second = await accepts(
      await invitation({ organizationId, email: 'ann@example.test', status: 'EXPIRED' }),
    );
    await schema.expectViolation(
      `UPDATE invitations SET status = 'PENDING' WHERE id = $1`,
      [second],
      { code: UNIQUE_VIOLATION, constraint: PENDING_INDEX },
    );
    await schema.client.query(
      `UPDATE invitations SET status = 'EXPIRED', closed_at = now() WHERE id = $1`,
      [first],
    );
    const result = await schema.client.query(
      `UPDATE invitations SET status = 'PENDING' WHERE id = $1`,
      [second],
    );
    expect(result.rowCount).toBe(1);
  });
});

describe('Invitation.acceptedByUserId is set together with acceptedAt (ERD §2.2)', () => {
  const CONSTRAINT = 'invitations_accepted_by_user_id_with_accepted_at';

  it('rejects an accepting user without an acceptance time', async () => {
    await schema.expectViolation(
      ...(await invitation({ acceptedByUserId: await insertUser(schema.client) })),
      { code: CHECK_VIOLATION, constraint: CONSTRAINT },
    );
  });

  it('rejects an acceptance time without an accepting user', async () => {
    await schema.expectViolation(...(await invitation({ acceptedAt: new Date() })), {
      code: CHECK_VIOLATION,
      constraint: CONSTRAINT,
    });
  });

  it('accepts both together and neither', async () => {
    await accepts(
      await invitation({
        status: 'ACCEPTED',
        acceptedByUserId: await insertUser(schema.client),
        acceptedAt: new Date(),
      }),
    );
    await accepts(await invitation());
  });

  it('rejects an update that sets one of the two, and accepts both at once', async () => {
    const id = await accepts(await invitation());
    const userId = await insertUser(schema.client);
    await schema.expectViolation(
      'UPDATE invitations SET accepted_by_user_id = $2 WHERE id = $1',
      [id, userId],
      { code: CHECK_VIOLATION, constraint: CONSTRAINT },
    );
    await schema.expectViolation('UPDATE invitations SET accepted_at = now() WHERE id = $1', [id], {
      code: CHECK_VIOLATION,
      constraint: CONSTRAINT,
    });
    const result = await schema.client.query(
      `UPDATE invitations SET status = 'ACCEPTED', accepted_by_user_id = $2, accepted_at = now()
        WHERE id = $1`,
      [id, userId],
    );
    expect(result.rowCount).toBe(1);
  });
});

describe('Invitation uniques and replacement chain (ERD §2.2, §3.2 item 14)', () => {
  it('rejects a duplicate token verifier and accepts different ones', async () => {
    const tokenVerifier = randomBytes(32);
    await accepts(await invitation({ tokenVerifier }));
    await schema.expectViolation(...(await invitation({ tokenVerifier })), {
      code: UNIQUE_VIOLATION,
      constraint: 'invitations_token_verifier_key',
    });
    await accepts(await invitation({ tokenVerifier: randomBytes(32) }));
  });

  it('lets an invitation replace exactly one earlier invitation, and one replacement per invitation', async () => {
    const organizationId = await insertOrganization(schema.client);
    const first = await accepts(
      await invitation({ organizationId, email: 'ann@example.test', status: 'SUPERSEDED' }),
    );
    const second = await accepts(
      await invitation({
        organizationId,
        email: 'ann@example.test',
        status: 'SUPERSEDED',
        replacesInvitationId: first,
      }),
    );
    // A third link of the chain is fine; a second replacement of the same row is not.
    await accepts(
      await invitation({ organizationId, email: 'ann@example.test', replacesInvitationId: second }),
    );
    await schema.expectViolation(
      ...(await invitation({
        organizationId,
        email: 'bob@example.test',
        replacesInvitationId: first,
      })),
      { code: UNIQUE_VIOLATION, constraint: 'invitations_replaces_invitation_id_key' },
    );
  });

  it('accepts several invitations that replace nothing', async () => {
    await accepts(await invitation({ replacesInvitationId: null }));
    await accepts(await invitation({ replacesInvitationId: null }));
  });

  it('rejects replacing an invitation that does not exist', async () => {
    await schema.expectViolation(...(await invitation({ replacesInvitationId: uuidv7() })), {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'invitations_replaces_invitation_id_fkey',
    });
  });

  it('rejects an inviter and an accepting user that do not exist', async () => {
    const organizationId = await insertOrganization(schema.client);
    await schema.expectViolation(
      INSERT_INVITATION,
      [
        uuidv7(),
        organizationId,
        null,
        'a@example.test',
        'MEMBER',
        uuidv7(),
        randomBytes(32),
        'PENDING',
        null,
        null,
        null,
      ],
      { code: FOREIGN_KEY_VIOLATION, constraint: 'invitations_inviter_user_id_fkey' },
    );
    await schema.expectViolation(
      ...(await invitation({ acceptedByUserId: uuidv7(), acceptedAt: new Date() })),
      { code: FOREIGN_KEY_VIOLATION, constraint: 'invitations_accepted_by_user_id_fkey' },
    );
  });
});

describe('MembershipEvent column shape (ERD §2.2)', () => {
  it('has the nullable columns the ERD leaves unconstrained and no others', async () => {
    const columns = await schema.columns('membership_events');
    expect(
      columns
        .filter((column) => column.nullable)
        .map((column) => column.name)
        .sort(),
    ).toEqual(['invitation_id', 'organization_membership_id', 'workspace_membership_id']);
    expect(columns.find((column) => column.name === 'event_type')).toMatchObject({
      type: 'membership_event_type',
      nullable: false,
    });
  });
});

describe('MembershipEvent belongs to exactly one episode (ERD §2.2, §3.2 items 17-18)', () => {
  const CONSTRAINT = 'membership_events_exactly_one_episode';

  it('rejects an event with neither episode', async () => {
    await schema.expectViolation(...(await event({ organizationMembershipId: null })), {
      code: CHECK_VIOLATION,
      constraint: CONSTRAINT,
    });
  });

  it('rejects an event with both episodes', async () => {
    await schema.expectViolation(
      ...(await event({
        workspaceMembershipId: await insertWorkspaceMembership(schema.client),
      })),
      { code: CHECK_VIOLATION, constraint: CONSTRAINT },
    );
  });

  it('accepts an event for an organization episode and one for a workspace episode', async () => {
    await accepts(await event());
    await accepts(
      await event({
        organizationMembershipId: null,
        workspaceMembershipId: await insertWorkspaceMembership(schema.client),
      }),
    );
  });

  it('rejects an update that leaves the event with no episode', async () => {
    const id = await accepts(await event());
    await schema.expectViolation(
      'UPDATE membership_events SET organization_membership_id = NULL WHERE id = $1',
      [id],
      { code: CHECK_VIOLATION, constraint: CONSTRAINT },
    );
  });

  it('rejects episodes and actors that do not exist', async () => {
    await schema.expectViolation(...(await event({ organizationMembershipId: uuidv7() })), {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'membership_events_organization_membership_id_fkey',
    });
    await schema.expectViolation(
      ...(await event({ organizationMembershipId: null, workspaceMembershipId: uuidv7() })),
      { code: FOREIGN_KEY_VIOLATION, constraint: 'membership_events_workspace_membership_id_fkey' },
    );
    await schema.expectViolation(
      INSERT_EVENT,
      [uuidv7(), await insertOrganizationMembership(schema.client), null, uuidv7(), 'JOINED', null],
      { code: FOREIGN_KEY_VIOLATION, constraint: 'membership_events_actor_user_id_fkey' },
    );
  });
});

describe('MembershipEvent.invitationId is set iff PROMOTED_TO_OWNER (ERD §2.2, D-20)', () => {
  const CONSTRAINT = 'membership_events_invitation_iff_promoted';
  const OTHER_TYPES = [
    'JOINED',
    'DEACTIVATED',
    'REACTIVATED',
    'REMOVED',
    'LEFT',
    'ENDED_BY_ORGANIZATION',
    'REVIEWER_GRANTED',
    'REVIEWER_REVOKED',
  ];

  it.each(OTHER_TYPES)('rejects a %s event that carries an invitation', async (eventType) => {
    await schema.expectViolation(
      ...(await event({ eventType, invitationId: await insertInvitation(schema.client) })),
      { code: CHECK_VIOLATION, constraint: CONSTRAINT },
    );
  });

  it('rejects a PROMOTED_TO_OWNER event without an invitation', async () => {
    await schema.expectViolation(...(await event({ eventType: 'PROMOTED_TO_OWNER' })), {
      code: CHECK_VIOLATION,
      constraint: CONSTRAINT,
    });
  });

  it('accepts PROMOTED_TO_OWNER with an invitation and every other type without one', async () => {
    await accepts(
      await event({
        eventType: 'PROMOTED_TO_OWNER',
        invitationId: await insertInvitation(schema.client, { role: 'OWNER' }),
      }),
    );
    for (const eventType of OTHER_TYPES) {
      await accepts(await event({ eventType }));
    }
  });

  it('rejects an update of the type that breaks the pairing', async () => {
    const id = await accepts(
      await event({
        eventType: 'PROMOTED_TO_OWNER',
        invitationId: await insertInvitation(schema.client),
      }),
    );
    await schema.expectViolation(
      `UPDATE membership_events SET event_type = 'JOINED' WHERE id = $1`,
      [id],
      { code: CHECK_VIOLATION, constraint: CONSTRAINT },
    );
  });

  it('rejects a second promotion event for one invitation and accepts different invitations', async () => {
    const invitationId = await insertInvitation(schema.client);
    await accepts(await event({ eventType: 'PROMOTED_TO_OWNER', invitationId }));
    await schema.expectViolation(
      ...(await event({ eventType: 'PROMOTED_TO_OWNER', invitationId })),
      { code: UNIQUE_VIOLATION, constraint: 'membership_events_invitation_id_key' },
    );
    await accepts(
      await event({
        eventType: 'PROMOTED_TO_OWNER',
        invitationId: await insertInvitation(schema.client),
      }),
    );
  });

  it('rejects a promotion event for an invitation that does not exist', async () => {
    await schema.expectViolation(
      ...(await event({ eventType: 'PROMOTED_TO_OWNER', invitationId: uuidv7() })),
      { code: FOREIGN_KEY_VIOLATION, constraint: 'membership_events_invitation_id_fkey' },
    );
  });
});

describe('Foreign keys are ON DELETE RESTRICT (ERD §5.1, §3.2 items 12-14 and 17-19, §3.7)', () => {
  const summarize = async (table: string) =>
    (await schema.constraints(table))
      .filter((constraint) => constraint.contype === 'f')
      .map((constraint) => [constraint.name, constraint.referencesTable, constraint.deleteAction]);

  it('declares restrict on every foreign key of both tables', async () => {
    expect(await summarize('invitations')).toEqual([
      ['invitations_accepted_by_user_id_fkey', 'users', 'r'],
      ['invitations_inviter_user_id_fkey', 'users', 'r'],
      ['invitations_organization_id_fkey', 'organizations', 'r'],
      ['invitations_replaces_invitation_id_fkey', 'invitations', 'r'],
      ['invitations_workspace_id_organization_id_fkey', 'workspaces', 'r'],
    ]);
    expect(await summarize('membership_events')).toEqual([
      ['membership_events_actor_user_id_fkey', 'users', 'r'],
      ['membership_events_invitation_id_fkey', 'invitations', 'r'],
      ['membership_events_organization_membership_id_fkey', 'organization_memberships', 'r'],
      ['membership_events_workspace_membership_id_fkey', 'workspace_memberships', 'r'],
    ]);
  });

  it('rejects deleting what an invitation references', async () => {
    const organizationId = await insertOrganization(schema.client);
    const workspaceId = await insertWorkspace(schema.client, { organizationId });
    const inviterUserId = await insertUser(schema.client);
    const acceptedByUserId = await insertUser(schema.client);
    const replaced = await insertInvitation(schema.client, { status: 'SUPERSEDED' });
    await insertInvitation(schema.client, {
      organizationId,
      workspaceId,
      inviterUserId,
      acceptedByUserId,
      acceptedAt: new Date(),
      replacesInvitationId: replaced,
    });
    const expectations: [string, string, string][] = [
      ['users', inviterUserId, 'invitations_inviter_user_id_fkey'],
      ['users', acceptedByUserId, 'invitations_accepted_by_user_id_fkey'],
      ['workspaces', workspaceId, WORKSPACE_FK],
      ['invitations', replaced, 'invitations_replaces_invitation_id_fkey'],
    ];
    for (const [table, id, constraint] of expectations) {
      await schema.expectViolation(`DELETE FROM ${table} WHERE id = $1`, [id], {
        code: RESTRICT_VIOLATION,
        constraint,
      });
    }
    expect(await scalar('SELECT count(*) FROM invitations', [])).toBe('2');
  });

  it('rejects deleting an organization that has an invitation', async () => {
    const organizationId = await insertOrganization(schema.client);
    await insertInvitation(schema.client, { organizationId });
    await schema.expectViolation('DELETE FROM organizations WHERE id = $1', [organizationId], {
      code: RESTRICT_VIOLATION,
      constraint: 'invitations_organization_id_fkey',
    });
  });

  it('rejects deleting what a membership event references', async () => {
    const organizationMembershipId = await insertOrganizationMembership(schema.client);
    const actorUserId = await insertUser(schema.client);
    const invitationId = await insertInvitation(schema.client);
    await insertMembershipEvent(schema.client, {
      organizationMembershipId,
      actorUserId,
      eventType: 'PROMOTED_TO_OWNER',
      invitationId,
    });
    const workspaceMembershipId = await insertWorkspaceMembership(schema.client);
    await insertMembershipEvent(schema.client, { workspaceMembershipId });
    const expectations: [string, string, string][] = [
      [
        'organization_memberships',
        organizationMembershipId,
        'membership_events_organization_membership_id_fkey',
      ],
      ['users', actorUserId, 'membership_events_actor_user_id_fkey'],
      ['invitations', invitationId, 'membership_events_invitation_id_fkey'],
      [
        'workspace_memberships',
        workspaceMembershipId,
        'membership_events_workspace_membership_id_fkey',
      ],
    ];
    for (const [table, id, constraint] of expectations) {
      await schema.expectViolation(`DELETE FROM ${table} WHERE id = $1`, [id], {
        code: RESTRICT_VIOLATION,
        constraint,
      });
    }
    expect(await scalar('SELECT count(*) FROM membership_events', [])).toBe('2');
  });

  it('deletes events and invitations that nothing depends on', async () => {
    const eventId = await insertMembershipEvent(schema.client);
    const invitationId = await insertInvitation(schema.client);
    const removeEvent = await schema.client.query('DELETE FROM membership_events WHERE id = $1', [
      eventId,
    ]);
    const removeInvitation = await schema.client.query('DELETE FROM invitations WHERE id = $1', [
      invitationId,
    ]);
    expect([removeEvent.rowCount, removeInvitation.rowCount]).toEqual([1, 1]);
  });
});
