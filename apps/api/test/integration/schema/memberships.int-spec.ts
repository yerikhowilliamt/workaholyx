// B1.4 membership episodes (ERD §2.2, §3.2 items 5-6 and 9-11, §5.1, §5.2) on real PostgreSQL:
// OrganizationMembership and WorkspaceMembership. Every object has one write PostgreSQL must reject
// (SQLSTATE plus constraint name or trigger message) and one it must accept. Rows are inserted with
// raw SQL; the catalog readers prove what a rejected write cannot (nullability, foreign key delete
// action, index predicate, the trigger's timing). The invitation and event tables are in
// invitations.int-spec.ts.
import { uuidv7 } from '../../../src/common/ids/uuidv7';
import {
  insertInvitation,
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
// The recorded decision for the role-promotion trigger (migration, Part 2).
const PROMOTION_CODE = '55000';
const ENDED_AT = new Date('2026-10-01T10:00:00Z');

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

const INSERT_ORGANIZATION_EPISODE = `INSERT INTO organization_memberships (id, organization_id,
    user_id, role, status, end_reason, accepted_invitation_id, joined_at, ended_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, now(), $8)`;
const INSERT_WORKSPACE_EPISODE = `INSERT INTO workspace_memberships (id, workspace_id,
    organization_id, user_id, organization_membership_id, role, status, end_reason,
    accepted_invitation_id, joined_at, ended_at, updated_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now(), $10, now())`;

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

interface EpisodeOptions {
  role?: string;
  status?: string;
  endReason?: string | null;
  endedAt?: Date | null;
  acceptedInvitationId?: string | null;
}

/** A place where episodes are inserted: one organization and user, or one workspace and user. */
interface EpisodeSource {
  /** A statement that inserts one more episode in this scope. */
  episode(options?: EpisodeOptions): Promise<Statement>;
  /** The same container, another user. */
  otherUser(): Promise<EpisodeSource>;
  /** The same user, another organization (or another workspace of the same organization). */
  otherContainer(): Promise<EpisodeSource>;
}

interface EpisodeKind {
  label: string;
  table: string;
  currentIndex: string;
  currentKeys: string[];
  acceptedInvitationIndex: string;
  source(): Promise<EpisodeSource>;
}

function organizationSource(scope: { organizationId: string; userId: string }): EpisodeSource {
  return {
    episode: (options = {}) =>
      Promise.resolve([
        INSERT_ORGANIZATION_EPISODE,
        [
          uuidv7(),
          scope.organizationId,
          scope.userId,
          options.role ?? 'MEMBER',
          options.status ?? 'ACTIVE',
          options.endReason ?? null,
          options.acceptedInvitationId ?? null,
          options.endedAt ?? null,
        ],
      ]),
    otherUser: async () =>
      organizationSource({ ...scope, userId: await insertUser(schema.client) }),
    otherContainer: async () =>
      organizationSource({ ...scope, organizationId: await insertOrganization(schema.client) }),
  };
}

interface WorkspaceScope {
  organizationId: string;
  workspaceId: string;
  userId: string;
  organizationMembershipId: string;
}

async function workspaceScope(): Promise<WorkspaceScope> {
  const organizationId = await insertOrganization(schema.client);
  const workspaceId = await insertWorkspace(schema.client, { organizationId });
  const userId = await insertUser(schema.client);
  const organizationMembershipId = await insertOrganizationMembership(schema.client, {
    organizationId,
    userId,
  });
  return { organizationId, workspaceId, userId, organizationMembershipId };
}

/** The statement for a workspace episode; each one gets its own invitation unless one is given. */
async function workspaceEpisode(
  scope: WorkspaceScope,
  options: EpisodeOptions = {},
): Promise<Statement> {
  const acceptedInvitationId =
    options.acceptedInvitationId ??
    (await insertInvitation(schema.client, { workspaceId: scope.workspaceId }));
  return [
    INSERT_WORKSPACE_EPISODE,
    [
      uuidv7(),
      scope.workspaceId,
      scope.organizationId,
      scope.userId,
      scope.organizationMembershipId,
      options.role ?? 'MEMBER',
      options.status ?? 'ACTIVE',
      options.endReason ?? null,
      acceptedInvitationId,
      options.endedAt ?? null,
    ],
  ];
}

function workspaceSource(scope: WorkspaceScope): EpisodeSource {
  return {
    episode: (options) => workspaceEpisode(scope, options),
    otherUser: async () => {
      const userId = await insertUser(schema.client);
      const organizationMembershipId = await insertOrganizationMembership(schema.client, {
        organizationId: scope.organizationId,
        userId,
      });
      return workspaceSource({ ...scope, userId, organizationMembershipId });
    },
    otherContainer: async () =>
      workspaceSource({
        ...scope,
        workspaceId: await insertWorkspace(schema.client, {
          organizationId: scope.organizationId,
        }),
      }),
  };
}

const ORGANIZATION_KIND: EpisodeKind = {
  label: 'OrganizationMembership',
  table: 'organization_memberships',
  currentIndex: 'organization_memberships_current_episode_key',
  currentKeys: ['organization_id', 'user_id'],
  acceptedInvitationIndex: 'organization_memberships_accepted_invitation_id_key',
  source: async () =>
    organizationSource({
      organizationId: await insertOrganization(schema.client),
      userId: await insertUser(schema.client),
    }),
};

const WORKSPACE_KIND: EpisodeKind = {
  label: 'WorkspaceMembership',
  table: 'workspace_memberships',
  currentIndex: 'workspace_memberships_current_episode_key',
  currentKeys: ['workspace_id', 'user_id'],
  acceptedInvitationIndex: 'workspace_memberships_accepted_invitation_id_key',
  source: async () => workspaceSource(await workspaceScope()),
};

const KINDS = [ORGANIZATION_KIND, WORKSPACE_KIND];

describe('Column shape (ERD §2.2)', () => {
  const nullable = async (table: string) =>
    (await schema.columns(table))
      .filter((column) => column.nullable)
      .map((column) => column.name)
      .sort();

  it('has the nullable columns the ERD leaves unconstrained and no others', async () => {
    expect(await nullable('organization_memberships')).toEqual([
      'accepted_invitation_id',
      'deactivated_at',
      'end_reason',
      'ended_at',
    ]);
    // Every workspace episode starts from an invitation: accepted_invitation_id is NOT NULL.
    expect(await nullable('workspace_memberships')).toEqual([
      'deactivated_at',
      'end_reason',
      'ended_at',
    ]);
  });

  it('uses the enum types and defaults reviewer_eligible to false', async () => {
    for (const table of ['organization_memberships', 'workspace_memberships']) {
      const columns = await schema.columns(table);
      const column = (name: string) => columns.find((candidate) => candidate.name === name);
      expect(column('role')).toMatchObject({ type: 'role', default: null });
      expect(column('status')).toMatchObject({ type: 'membership_status', default: null });
      expect(column('end_reason')).toMatchObject({ type: 'membership_end_reason' });
    }
    const workspace = await schema.columns('workspace_memberships');
    expect(workspace.find((column) => column.name === 'reviewer_eligible')).toMatchObject({
      type: 'boolean',
      default: 'false',
      nullable: false,
    });
  });
});

describe('Enumerations (ERD §2.8)', () => {
  it('has the Role values in ERD order and rejects another value', async () => {
    expect(await schema.enumValues('role')).toEqual(['OWNER', 'MEMBER']);
    const source = await ORGANIZATION_KIND.source();
    await schema.expectViolation(...(await source.episode({ role: 'BOGUS' })), {
      code: INVALID_TEXT,
      message: 'invalid input value for enum role: "BOGUS"',
    });
  });

  it('has the MembershipStatus values in ERD order and rejects another value', async () => {
    expect(await schema.enumValues('membership_status')).toEqual([
      'ACTIVE',
      'DEACTIVATED',
      'ENDED',
    ]);
    const source = await WORKSPACE_KIND.source();
    await schema.expectViolation(...(await source.episode({ status: 'BOGUS' })), {
      code: INVALID_TEXT,
      message: 'invalid input value for enum membership_status: "BOGUS"',
    });
  });

  it('has the MembershipEndReason values in ERD order and rejects another value', async () => {
    expect(await schema.enumValues('membership_end_reason')).toEqual([
      'REMOVED',
      'LEFT',
      'ORGANIZATION_ENDED',
    ]);
    const source = await ORGANIZATION_KIND.source();
    await schema.expectViolation(
      ...(await source.episode({ status: 'ENDED', endReason: 'BOGUS', endedAt: ENDED_AT })),
      {
        code: INVALID_TEXT,
        message: 'invalid input value for enum membership_end_reason: "BOGUS"',
      },
    );
  });
});

describe.each(KINDS)('$label: one current episode (ERD §5.2, §3.2 items 6 and 10)', (kind) => {
  it('is a partial unique index on the user and container, for episodes that are not ENDED', async () => {
    const found = (await schema.indexes(kind.table)).filter(
      (index) => index.name === kind.currentIndex,
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      unique: true,
      primary: false,
      keys: kind.currentKeys,
      hasExpressions: false,
      predicate: "(status <> 'ENDED'::membership_status)",
    });
  });

  it.each(['ACTIVE', 'DEACTIVATED'])(
    'rejects a second current episode while the first is %s',
    async (status) => {
      const source = await kind.source();
      await accepts(await source.episode({ status }));
      await schema.expectViolation(...(await source.episode()), {
        code: UNIQUE_VIOLATION,
        constraint: kind.currentIndex,
      });
      await schema.expectViolation(...(await source.episode({ status: 'DEACTIVATED' })), {
        code: UNIQUE_VIOLATION,
        constraint: kind.currentIndex,
      });
    },
  );

  it('accepts a new current episode after the first one ENDED, and any number of ENDED ones', async () => {
    const source = await kind.source();
    const ended = { status: 'ENDED', endReason: 'REMOVED', endedAt: ENDED_AT };
    await accepts(await source.episode(ended));
    await accepts(await source.episode({ ...ended, endReason: 'LEFT' }));
    await accepts(await source.episode());
    // The current one blocks a further current episode but not a further ended one.
    await schema.expectViolation(...(await source.episode()), {
      code: UNIQUE_VIOLATION,
      constraint: kind.currentIndex,
    });
    await accepts(await source.episode(ended));
    expect(await scalar(`SELECT count(*) FROM ${kind.table}`, [])).toBe('4');
  });

  it('accepts a current episode for another user and for another container', async () => {
    const source = await kind.source();
    await accepts(await source.episode());
    await accepts(await (await source.otherUser()).episode());
    await accepts(await (await source.otherContainer()).episode());
  });

  it('rejects reactivating an ended episode while another one is current, and allows it otherwise', async () => {
    const source = await kind.source();
    const endedId = await accepts(
      await source.episode({ status: 'ENDED', endReason: 'LEFT', endedAt: ENDED_AT }),
    );
    const reactivate = `UPDATE ${kind.table}
       SET status = 'ACTIVE', end_reason = NULL, ended_at = NULL WHERE id = $1`;
    const currentId = await accepts(await source.episode());
    await schema.expectViolation(reactivate, [endedId], {
      code: UNIQUE_VIOLATION,
      constraint: kind.currentIndex,
    });
    await schema.client.query(`UPDATE ${kind.table} SET status = 'DEACTIVATED' WHERE id = $1`, [
      currentId,
    ]);
    await schema.expectViolation(reactivate, [endedId], {
      code: UNIQUE_VIOLATION,
      constraint: kind.currentIndex,
    });
    await schema.client.query(
      `UPDATE ${kind.table} SET status = 'ENDED', end_reason = 'LEFT', ended_at = $2 WHERE id = $1`,
      [currentId, ENDED_AT],
    );
    const result = await schema.client.query(reactivate, [endedId]);
    expect(result.rowCount).toBe(1);
  });
});

describe.each(KINDS)('$label: endReason and endedAt (ERD §2.2)', (kind) => {
  const reasonIff = `${kind.table}_end_reason_iff_ended`;
  const endedAtIff = `${kind.table}_ended_at_iff_ended`;

  it('rejects an ENDED episode without an end reason', async () => {
    const source = await kind.source();
    await schema.expectViolation(
      ...(await source.episode({ status: 'ENDED', endedAt: ENDED_AT })),
      { code: CHECK_VIOLATION, constraint: reasonIff },
    );
  });

  it('rejects an ENDED episode without an end time', async () => {
    const source = await kind.source();
    await schema.expectViolation(
      ...(await source.episode({ status: 'ENDED', endReason: 'LEFT' })),
      { code: CHECK_VIOLATION, constraint: endedAtIff },
    );
  });

  it.each(['ACTIVE', 'DEACTIVATED'])('rejects a %s episode with an end time', async (status) => {
    const source = await kind.source();
    await schema.expectViolation(...(await source.episode({ status, endedAt: ENDED_AT })), {
      code: CHECK_VIOLATION,
      constraint: endedAtIff,
    });
  });

  it('rejects a current episode with an end reason (REMOVED or LEFT), on insert and update', async () => {
    const source = await kind.source();
    await schema.expectViolation(...(await source.episode({ endReason: 'LEFT' })), {
      code: CHECK_VIOLATION,
      constraint: reasonIff,
    });
    const id = await accepts(await source.episode());
    await schema.expectViolation(
      `UPDATE ${kind.table} SET end_reason = 'REMOVED' WHERE id = $1`,
      [id],
      { code: CHECK_VIOLATION, constraint: reasonIff },
    );
  });

  it('rejects an update to ENDED that sets only one of the two fields, and accepts both together', async () => {
    const source = await kind.source();
    const id = await accepts(await source.episode());
    await schema.expectViolation(
      `UPDATE ${kind.table} SET status = 'ENDED', ended_at = $2 WHERE id = $1`,
      [id, ENDED_AT],
      { code: CHECK_VIOLATION, constraint: reasonIff },
    );
    await schema.expectViolation(
      `UPDATE ${kind.table} SET status = 'ENDED', end_reason = 'LEFT' WHERE id = $1`,
      [id],
      { code: CHECK_VIOLATION, constraint: endedAtIff },
    );
    const result = await schema.client.query(
      `UPDATE ${kind.table} SET status = 'ENDED', end_reason = 'LEFT', ended_at = $2 WHERE id = $1`,
      [id, ENDED_AT],
    );
    expect(result.rowCount).toBe(1);
  });

  it.each(['REMOVED', 'LEFT'])(
    'accepts an ENDED episode with reason %s and an end time',
    async (reason) => {
      const source = await kind.source();
      await accepts(
        await source.episode({ status: 'ENDED', endReason: reason, endedAt: ENDED_AT }),
      );
    },
  );

  it('accepts ACTIVE and DEACTIVATED episodes with neither field', async () => {
    const source = await kind.source();
    await accepts(await (await source.otherUser()).episode({ status: 'ACTIVE' }));
    await accepts(await (await source.otherUser()).episode({ status: 'DEACTIVATED' }));
  });
});

describe('OrganizationMembership.endReason is REMOVED or LEFT only (ERD §2.2)', () => {
  it('rejects an ENDED organization episode with ORGANIZATION_ENDED', async () => {
    const source = await ORGANIZATION_KIND.source();
    await schema.expectViolation(
      ...(await source.episode({
        status: 'ENDED',
        endReason: 'ORGANIZATION_ENDED',
        endedAt: ENDED_AT,
      })),
      { code: CHECK_VIOLATION, constraint: 'organization_memberships_end_reason_values' },
    );
  });

  it('accepts REMOVED and LEFT', async () => {
    const source = await ORGANIZATION_KIND.source();
    for (const endReason of ['REMOVED', 'LEFT']) {
      await accepts(await source.episode({ status: 'ENDED', endReason, endedAt: ENDED_AT }));
    }
  });
});

describe('WorkspaceMembership.endReason may be ORGANIZATION_ENDED (ERD §2.2, §2.8)', () => {
  it('accepts an ENDED workspace episode with ORGANIZATION_ENDED', async () => {
    const source = await WORKSPACE_KIND.source();
    await accepts(
      await source.episode({
        status: 'ENDED',
        endReason: 'ORGANIZATION_ENDED',
        endedAt: ENDED_AT,
      }),
    );
  });
});

describe('OrganizationMembership UNIQUE (id, organizationId, userId) (ERD §5.2)', () => {
  it('is a unique index on exactly those columns', async () => {
    const found = (await schema.indexes('organization_memberships')).filter(
      (index) => index.name === 'organization_memberships_id_organization_id_user_id_key',
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      unique: true,
      primary: false,
      keys: ['id', 'organization_id', 'user_id'],
      predicate: null,
    });
  });
});

describe('WorkspaceMembership composite foreign keys (ERD §2.2, §5.2, §3.2 items 9-11)', () => {
  const WORKSPACE_FK = 'workspace_memberships_workspace_id_organization_id_fkey';
  // Prisma cuts a generated name at 63 characters.
  const EPISODE_FK = 'workspace_memberships_organization_membership_id_organizat_fkey';

  it('declares both composite keys with the columns and targets of the ERD', async () => {
    const foreignKeys = (await schema.constraints('workspace_memberships')).filter(
      (constraint) => constraint.contype === 'f',
    );
    const byName = (name: string) => foreignKeys.find((constraint) => constraint.name === name);
    expect(byName(WORKSPACE_FK)).toMatchObject({
      columns: ['workspace_id', 'organization_id'],
      referencesTable: 'workspaces',
    });
    expect(byName(EPISODE_FK)).toMatchObject({
      columns: ['organization_membership_id', 'organization_id', 'user_id'],
      referencesTable: 'organization_memberships',
    });
  });

  it('accepts an episode that belongs to the same user and organization', async () => {
    const scope = await workspaceScope();
    await accepts(await workspaceEpisode(scope));
  });

  it("rejects an episode that points at another user's organization episode", async () => {
    const scope = await workspaceScope();
    const otherUser = await insertUser(schema.client);
    const otherEpisode = await insertOrganizationMembership(schema.client, {
      organizationId: scope.organizationId,
      userId: otherUser,
    });
    await schema.expectViolation(
      ...(await workspaceEpisode({ ...scope, organizationMembershipId: otherEpisode })),
      { code: FOREIGN_KEY_VIOLATION, constraint: EPISODE_FK },
    );
    // The same episode is fine for the user it belongs to.
    await accepts(
      await workspaceEpisode({
        ...scope,
        userId: otherUser,
        organizationMembershipId: otherEpisode,
      }),
    );
  });

  it("rejects an episode that points at the same user's episode in another organization", async () => {
    const scope = await workspaceScope();
    const elsewhere = await insertOrganizationMembership(schema.client, {
      organizationId: await insertOrganization(schema.client),
      userId: scope.userId,
    });
    await schema.expectViolation(
      ...(await workspaceEpisode({ ...scope, organizationMembershipId: elsewhere })),
      { code: FOREIGN_KEY_VIOLATION, constraint: EPISODE_FK },
    );
  });

  it('rejects an episode whose workspace belongs to another organization than the one it names', async () => {
    const scope = await workspaceScope();
    const foreignWorkspace = await insertWorkspace(schema.client);
    // The invitation is the organization's own, so only the workspace key is wrong.
    const acceptedInvitationId = await insertInvitation(schema.client, {
      organizationId: scope.organizationId,
    });
    await schema.expectViolation(
      ...(await workspaceEpisode(
        { ...scope, workspaceId: foreignWorkspace },
        { acceptedInvitationId },
      )),
      { code: FOREIGN_KEY_VIOLATION, constraint: WORKSPACE_FK },
    );
  });

  it('rejects an organization episode and an invitation that do not exist', async () => {
    const scope = await workspaceScope();
    await schema.expectViolation(
      ...(await workspaceEpisode({ ...scope, organizationMembershipId: uuidv7() })),
      { code: FOREIGN_KEY_VIOLATION, constraint: EPISODE_FK },
    );
    await schema.expectViolation(
      ...(await workspaceEpisode(scope, { acceptedInvitationId: uuidv7() })),
      {
        code: FOREIGN_KEY_VIOLATION,
        constraint: 'workspace_memberships_accepted_invitation_id_fkey',
      },
    );
  });

  it('rejects an organization episode for an unknown user', async () => {
    const organizationId = await insertOrganization(schema.client);
    await schema.expectViolation(
      INSERT_ORGANIZATION_EPISODE,
      [uuidv7(), organizationId, uuidv7(), 'MEMBER', 'ACTIVE', null, null, null],
      { code: FOREIGN_KEY_VIOLATION, constraint: 'organization_memberships_user_id_fkey' },
    );
    await schema.expectViolation(
      INSERT_ORGANIZATION_EPISODE,
      [uuidv7(), uuidv7(), await insertUser(schema.client), 'MEMBER', 'ACTIVE', null, null, null],
      { code: FOREIGN_KEY_VIOLATION, constraint: 'organization_memberships_organization_id_fkey' },
    );
  });
});

describe.each(KINDS)(
  '$label: accepted invitation is unique (ERD §2.2, §3.2 items 15-16)',
  (kind) => {
    it('rejects a second episode from the same invitation', async () => {
      const invitationId = await insertInvitation(schema.client);
      const first = await kind.source();
      const second = await kind.source();
      await accepts(await first.episode({ acceptedInvitationId: invitationId }));
      await schema.expectViolation(
        ...(await second.episode({ acceptedInvitationId: invitationId })),
        {
          code: UNIQUE_VIOLATION,
          constraint: kind.acceptedInvitationIndex,
        },
      );
    });

    it('accepts different invitations', async () => {
      const first = await kind.source();
      const second = await kind.source();
      await accepts(
        await first.episode({ acceptedInvitationId: await insertInvitation(schema.client) }),
      );
      await accepts(
        await second.episode({ acceptedInvitationId: await insertInvitation(schema.client) }),
      );
    });
  },
);

describe('Accepted invitation across the two episode tables (ERD §3.2 items 15-16, D-15)', () => {
  it('lets one invitation start one organization episode and one workspace episode', async () => {
    const scope = await workspaceScope();
    const invitationId = await insertInvitation(schema.client, {
      workspaceId: scope.workspaceId,
    });
    const otherOrganization = await insertOrganization(schema.client);
    await accepts(
      await organizationSource({ organizationId: otherOrganization, userId: scope.userId }).episode(
        {
          acceptedInvitationId: invitationId,
        },
      ),
    );
    await accepts(await workspaceEpisode(scope, { acceptedInvitationId: invitationId }));
  });

  it('accepts organization episodes without an invitation (the creator), more than once', async () => {
    const first = await ORGANIZATION_KIND.source();
    const second = await ORGANIZATION_KIND.source();
    await accepts(await first.episode({ acceptedInvitationId: null }));
    await accepts(await second.episode({ acceptedInvitationId: null }));
  });
});

describe.each(KINDS)('$label: role changes only from MEMBER to OWNER (ERD §5.2, D-20)', (kind) => {
  const message = `${kind.table}.role can only change from MEMBER to OWNER`;
  const trigger = `${kind.table}_role_promotion_only_trg`;

  const role = (id: string) => scalar(`SELECT role FROM ${kind.table} WHERE id = $1`, [id]);

  it('is one BEFORE UPDATE row trigger on role that calls the shared function', async () => {
    const triggers = await schema.triggers(kind.table);
    expect(triggers).toHaveLength(1);
    expect(triggers[0]).toMatchObject({
      name: trigger,
      function: 'membership_role_promotion_only',
      enabled: 'O',
    });
    expect(triggers[0]?.definition).toContain('BEFORE UPDATE OF role ON');
    expect(triggers[0]?.definition).toContain('FOR EACH ROW');
  });

  it('rejects OWNER to MEMBER and leaves the row unchanged', async () => {
    const source = await kind.source();
    const id = await accepts(await source.episode({ role: 'OWNER' }));
    await schema.expectViolation(`UPDATE ${kind.table} SET role = 'MEMBER' WHERE id = $1`, [id], {
      code: PROMOTION_CODE,
      message,
    });
    expect(await role(id)).toBe('OWNER');
  });

  it('rejects the demotion when other columns are updated in the same statement', async () => {
    const source = await kind.source();
    const id = await accepts(await source.episode({ role: 'OWNER' }));
    await schema.expectViolation(
      `UPDATE ${kind.table} SET role = 'MEMBER', status = 'DEACTIVATED' WHERE id = $1`,
      [id],
      { code: PROMOTION_CODE, message },
    );
    expect(await scalar(`SELECT status FROM ${kind.table} WHERE id = $1`, [id])).toBe('ACTIVE');
  });

  it('accepts MEMBER to OWNER, and then rejects going back', async () => {
    const source = await kind.source();
    const id = await accepts(await source.episode({ role: 'MEMBER' }));
    const result = await schema.client.query(
      `UPDATE ${kind.table} SET role = 'OWNER' WHERE id = $1`,
      [id],
    );
    expect(result.rowCount).toBe(1);
    expect(await role(id)).toBe('OWNER');
    await schema.expectViolation(`UPDATE ${kind.table} SET role = 'MEMBER' WHERE id = $1`, [id], {
      code: PROMOTION_CODE,
      message,
    });
  });

  it('accepts writing the same role again', async () => {
    const source = await kind.source();
    const owner = await accepts(await source.episode({ role: 'OWNER' }));
    const member = await accepts(await (await source.otherUser()).episode({ role: 'MEMBER' }));
    const cases: [id: string, same: string][] = [
      [owner, 'OWNER'],
      [member, 'MEMBER'],
    ];
    for (const [id, same] of cases) {
      const result = await schema.client.query(`UPDATE ${kind.table} SET role = $2 WHERE id = $1`, [
        id,
        same,
      ]);
      expect(result.rowCount).toBe(1);
    }
  });

  it('accepts updating every other column of an OWNER episode', async () => {
    const source = await kind.source();
    const id = await accepts(await source.episode({ role: 'OWNER' }));
    const result = await schema.client.query(
      `UPDATE ${kind.table} SET status = 'DEACTIVATED', deactivated_at = now() WHERE id = $1`,
      [id],
    );
    expect(result.rowCount).toBe(1);
    expect(await role(id)).toBe('OWNER');
  });

  it('does not restrict an insert: the creator starts as OWNER', async () => {
    const source = await kind.source();
    const id = await accepts(await source.episode({ role: 'OWNER' }));
    expect(await role(id)).toBe('OWNER');
  });
});

describe('Foreign keys are ON DELETE RESTRICT (ERD §5.1, §3.2 items 5-6, 9-11, 15-16)', () => {
  const summarize = async (table: string) =>
    (await schema.constraints(table))
      .filter((constraint) => constraint.contype === 'f')
      .map((constraint) => [constraint.name, constraint.referencesTable, constraint.deleteAction]);

  it('declares restrict on every foreign key of both episode tables', async () => {
    expect(await summarize('organization_memberships')).toEqual([
      ['organization_memberships_accepted_invitation_id_fkey', 'invitations', 'r'],
      ['organization_memberships_organization_id_fkey', 'organizations', 'r'],
      ['organization_memberships_user_id_fkey', 'users', 'r'],
    ]);
    expect(await summarize('workspace_memberships')).toEqual([
      ['workspace_memberships_accepted_invitation_id_fkey', 'invitations', 'r'],
      [
        'workspace_memberships_organization_membership_id_organizat_fkey',
        'organization_memberships',
        'r',
      ],
      ['workspace_memberships_user_id_fkey', 'users', 'r'],
      ['workspace_memberships_workspace_id_organization_id_fkey', 'workspaces', 'r'],
    ]);
  });

  it('rejects deleting a user, an organization or an invitation that an organization episode references', async () => {
    const invitationId = await insertInvitation(schema.client);
    const organizationId = await insertOrganization(schema.client);
    const userId = await insertUser(schema.client);
    await insertOrganizationMembership(schema.client, {
      organizationId,
      userId,
      acceptedInvitationId: invitationId,
    });
    await schema.expectViolation('DELETE FROM users WHERE id = $1', [userId], {
      code: RESTRICT_VIOLATION,
      constraint: 'organization_memberships_user_id_fkey',
    });
    await schema.expectViolation('DELETE FROM organizations WHERE id = $1', [organizationId], {
      code: RESTRICT_VIOLATION,
      constraint: 'organization_memberships_organization_id_fkey',
    });
    await schema.expectViolation('DELETE FROM invitations WHERE id = $1', [invitationId], {
      code: RESTRICT_VIOLATION,
      constraint: 'organization_memberships_accepted_invitation_id_fkey',
    });
  });

  it('rejects deleting an organization episode, a workspace or an invitation that a workspace episode references', async () => {
    const organizationId = await insertOrganization(schema.client);
    const workspaceId = await insertWorkspace(schema.client, { organizationId });
    const userId = await insertUser(schema.client);
    const organizationMembershipId = await insertOrganizationMembership(schema.client, {
      organizationId,
      userId,
    });
    // An organization invitation, so the membership is the only row that references it.
    const invitationId = await insertInvitation(schema.client, { organizationId });
    await insertWorkspaceMembership(schema.client, {
      workspaceId,
      organizationId,
      userId,
      organizationMembershipId,
      acceptedInvitationId: invitationId,
    });
    await schema.expectViolation(
      'DELETE FROM organization_memberships WHERE id = $1',
      [organizationMembershipId],
      {
        code: RESTRICT_VIOLATION,
        constraint: 'workspace_memberships_organization_membership_id_organizat_fkey',
      },
    );
    await schema.expectViolation('DELETE FROM workspaces WHERE id = $1', [workspaceId], {
      code: RESTRICT_VIOLATION,
      constraint: 'workspace_memberships_workspace_id_organization_id_fkey',
    });
    await schema.expectViolation('DELETE FROM invitations WHERE id = $1', [invitationId], {
      code: RESTRICT_VIOLATION,
      constraint: 'workspace_memberships_accepted_invitation_id_fkey',
    });
    expect(await scalar('SELECT count(*) FROM workspace_memberships', [])).toBe('1');
  });

  it('deletes episodes that nothing depends on, the workspace episode first', async () => {
    const workspaceEpisodeId = await insertWorkspaceMembership(schema.client);
    const row = await schema.client.query<{ organization_membership_id: string }>(
      'SELECT organization_membership_id FROM workspace_memberships WHERE id = $1',
      [workspaceEpisodeId],
    );
    const removeWorkspace = await schema.client.query(
      'DELETE FROM workspace_memberships WHERE id = $1',
      [workspaceEpisodeId],
    );
    const removeOrganization = await schema.client.query(
      'DELETE FROM organization_memberships WHERE id = $1',
      [row.rows[0]?.organization_membership_id],
    );
    expect([removeWorkspace.rowCount, removeOrganization.rowCount]).toEqual([1, 1]);
  });
});
