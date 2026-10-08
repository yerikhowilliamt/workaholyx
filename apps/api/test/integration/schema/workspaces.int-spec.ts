// B1.3 organizations and workspaces schema (ERD §2.2, §3.2 items 7-8, §3.7, §5.2) on real
// PostgreSQL. Every object has one write PostgreSQL must reject (SQLSTATE plus constraint name or
// trigger message) and one it must accept. Rows are inserted with raw SQL; the catalog readers
// prove what a rejected write cannot (column nullability, primary key, foreign key delete action,
// the trigger's timing).
import { uuidv7 } from '../../../src/common/ids/uuidv7';
import { insertOrganization, insertUser, insertWorkspace } from '../../support/fixtures';
import { openSchemaSession, type SchemaSession } from '../../support/schema';
import { connectTestDatabase, type TestDatabase } from '../database';

jest.setTimeout(30_000);

const UNIQUE_VIOLATION = '23505';
const CHECK_VIOLATION = '23514';
const FOREIGN_KEY_VIOLATION = '23503';
// ON DELETE RESTRICT raises restrict_violation; NO ACTION would raise 23503 at statement end.
const RESTRICT_VIOLATION = '23001';
const INVALID_TEXT = '22P02';
// The recorded decision for the review_required freeze trigger (migration, Part 2).
const FROZEN_CODE = '55000';
const FROZEN_MESSAGE = 'workspaces.review_required cannot change after the first card was created';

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

const INSERT_ORGANIZATION = `INSERT INTO organizations (id, name, description, created_by_user_id, updated_at)
  VALUES ($1, $2, $3, $4, now())`;
const INSERT_WORKSPACE = `INSERT INTO workspaces (id, organization_id, name, description, status,
    activated_at, review_required, first_card_created_at, timezone, created_by_user_id, updated_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())`;
const INSERT_LABEL =
  'INSERT INTO workspace_status_labels (workspace_id, status, display_name) VALUES ($1, $2, $3)';

const CARD_STATUSES = [
  'TO_DO',
  'IN_PROGRESS',
  'AWAITING_REVIEW',
  'IN_REVIEW',
  'DONE',
  'CANCELLED',
] as const;

type Statement = [sql: string, params: unknown[]];

async function organizationStatement(
  name: string,
  description: string | null = null,
): Promise<Statement> {
  const userId = await insertUser(schema.client);
  return [INSERT_ORGANIZATION, [uuidv7(), name, description, userId]];
}

async function workspaceStatement(
  overrides: {
    name?: string;
    description?: string | null;
    status?: string;
    activatedAt?: Date | null;
  } = {},
): Promise<Statement> {
  const userId = await insertUser(schema.client);
  const organizationId = await insertOrganization(schema.client, { createdByUserId: userId });
  return [
    INSERT_WORKSPACE,
    [
      uuidv7(),
      organizationId,
      overrides.name ?? 'Workspace',
      overrides.description ?? null,
      overrides.status ?? 'PENDING_ACTIVATION',
      overrides.activatedAt ?? null,
      true,
      null,
      'UTC',
      userId,
    ],
  ];
}

async function labelStatement(displayName: string): Promise<Statement> {
  const workspaceId = await insertWorkspace(schema.client);
  return [INSERT_LABEL, [workspaceId, 'TO_DO', displayName]];
}

async function accepts([sql, params]: Statement): Promise<void> {
  const result = await schema.client.query(sql, params);
  expect(result.rowCount).toBe(1);
}

async function reviewRequired(workspaceId: string): Promise<boolean> {
  const result = await schema.client.query<{ review_required: boolean }>(
    'SELECT review_required FROM workspaces WHERE id = $1',
    [workspaceId],
  );
  return result.rows[0]?.review_required === true;
}

interface TextRule {
  /** The statement that writes `value` into the column under test. */
  build: (value: string) => Promise<Statement>;
  /** The constraint name without its rule suffix, for example `organizations_name`. */
  base: string;
  max: number;
  /** A nonblank rule exists; otherwise the column is optional and NULL is accepted. */
  required: boolean;
  nullable?: () => Promise<Statement>;
}

// ERD §1.1: nonblank is btrim(col) <> '' and the limits count code points (char_length), not bytes.
function describeTextRule(title: string, rule: TextRule): void {
  describe(title, () => {
    if (rule.required) {
      it.each([
        ['empty', ''],
        ['spaces only', '   '],
      ])('rejects %s', async (_label, value) => {
        await schema.expectViolation(...(await rule.build(value)), {
          code: CHECK_VIOLATION,
          constraint: `${rule.base}_nonblank`,
        });
      });
    }

    it(`rejects ${String(rule.max + 1)} characters`, async () => {
      await schema.expectViolation(...(await rule.build('a'.repeat(rule.max + 1))), {
        code: CHECK_VIOLATION,
        constraint: `${rule.base}_max_length`,
      });
    });

    it(`accepts ${String(rule.max)} characters, counting code points (ASCII, accented, four-byte)`, async () => {
      await accepts(await rule.build('a'.repeat(rule.max)));
      await accepts(await rule.build('é'.repeat(rule.max)));
      // 4 bytes each, so a byte count would reject this at a quarter of the limit.
      await accepts(await rule.build('😀'.repeat(rule.max)));
    });

    it(`rejects ${String(rule.max + 1)} four-byte characters`, async () => {
      await schema.expectViolation(...(await rule.build('😀'.repeat(rule.max + 1))), {
        code: CHECK_VIOLATION,
        constraint: `${rule.base}_max_length`,
      });
    });

    if (!rule.required) {
      it('accepts NULL', async () => {
        const build = rule.nullable;
        if (!build) throw new Error('an optional rule needs a nullable statement');
        await accepts(await build());
      });
    }
  });
}

describe('Organization text limits (ERD §2.2, §1.1)', () => {
  describeTextRule('name', {
    base: 'organizations_name',
    max: 100,
    required: true,
    build: (value) => organizationStatement(value),
  });
  describeTextRule('description', {
    base: 'organizations_description',
    max: 1000,
    required: false,
    build: (value) => organizationStatement('Org', value),
    nullable: () => organizationStatement('Org', null),
  });
});

describe('Workspace text limits (ERD §2.2, §1.1)', () => {
  describeTextRule('name', {
    base: 'workspaces_name',
    max: 100,
    required: true,
    build: (value) => workspaceStatement({ name: value }),
  });
  describeTextRule('description', {
    base: 'workspaces_description',
    max: 1000,
    required: false,
    build: (value) => workspaceStatement({ description: value }),
    nullable: () => workspaceStatement({ description: null }),
  });
});

describe('WorkspaceStatusLabel display name (ERD §2.2)', () => {
  describeTextRule('displayName', {
    base: 'workspace_status_labels_display_name',
    max: 40,
    required: true,
    build: (value) => labelStatement(value),
  });
});

describe('Workspace.activatedAt is set if and only if ACTIVE (ERD §2.2)', () => {
  const CONSTRAINT = 'workspaces_activated_at_iff_active';

  it('rejects a PENDING_ACTIVATION workspace with an activation time', async () => {
    await schema.expectViolation(
      ...(await workspaceStatement({ status: 'PENDING_ACTIVATION', activatedAt: new Date() })),
      { code: CHECK_VIOLATION, constraint: CONSTRAINT },
    );
  });

  it('rejects an ACTIVE workspace without an activation time', async () => {
    await schema.expectViolation(...(await workspaceStatement({ status: 'ACTIVE' })), {
      code: CHECK_VIOLATION,
      constraint: CONSTRAINT,
    });
  });

  it('accepts a PENDING_ACTIVATION workspace without one and an ACTIVE workspace with one', async () => {
    await accepts(await workspaceStatement({ status: 'PENDING_ACTIVATION' }));
    await accepts(await workspaceStatement({ status: 'ACTIVE', activatedAt: new Date() }));
  });

  it('rejects an update to ACTIVE that leaves activated_at empty', async () => {
    const workspaceId = await insertWorkspace(schema.client);
    await schema.expectViolation(
      `UPDATE workspaces SET status = 'ACTIVE' WHERE id = $1`,
      [workspaceId],
      { code: CHECK_VIOLATION, constraint: CONSTRAINT },
    );
    await schema.expectViolation(
      `UPDATE workspaces SET activated_at = now() WHERE id = $1`,
      [workspaceId],
      { code: CHECK_VIOLATION, constraint: CONSTRAINT },
    );
  });

  it('accepts an update that sets status and activated_at together', async () => {
    const workspaceId = await insertWorkspace(schema.client);
    const result = await schema.client.query(
      `UPDATE workspaces SET status = 'ACTIVE', activated_at = now() WHERE id = $1`,
      [workspaceId],
    );
    expect(result.rowCount).toBe(1);
  });
});

describe('WorkspaceStatusLabel primary key (workspaceId, status) (ERD §2.2)', () => {
  it('is the composite primary key in the catalog', async () => {
    const primary = (await schema.constraints('workspace_status_labels')).filter(
      (constraint) => constraint.contype === 'p',
    );
    expect(primary).toHaveLength(1);
    expect(primary[0]).toMatchObject({
      name: 'workspace_status_labels_pkey',
      columns: ['workspace_id', 'status'],
    });
  });

  it('rejects a second label for one status of one workspace', async () => {
    const workspaceId = await insertWorkspace(schema.client);
    await schema.client.query(INSERT_LABEL, [workspaceId, 'IN_REVIEW', 'Review']);
    await schema.expectViolation(INSERT_LABEL, [workspaceId, 'IN_REVIEW', 'Other'], {
      code: UNIQUE_VIOLATION,
      constraint: 'workspace_status_labels_pkey',
    });
    const stored = await schema.client.query<{ display_name: string }>(
      'SELECT display_name FROM workspace_status_labels WHERE workspace_id = $1',
      [workspaceId],
    );
    expect(stored.rows).toEqual([{ display_name: 'Review' }]);
  });

  it('accepts one label for each of the six statuses, and the same status in another workspace', async () => {
    const first = await insertWorkspace(schema.client);
    const second = await insertWorkspace(schema.client);
    for (const status of CARD_STATUSES) {
      await schema.client.query(INSERT_LABEL, [first, status, `First ${status}`]);
    }
    await schema.client.query(INSERT_LABEL, [second, 'TO_DO', 'Second To Do']);
    const count = await schema.client.query<{ count: string }>(
      'SELECT count(*) FROM workspace_status_labels',
    );
    expect(Number(count.rows[0]?.count)).toBe(7);
  });
});

describe('Enumerations (ERD §2.8)', () => {
  it('has the WorkspaceStatus values in ERD order and rejects another value', async () => {
    expect(await schema.enumValues('workspace_status')).toEqual(['PENDING_ACTIVATION', 'ACTIVE']);
    const [sql, params] = await workspaceStatement({ status: 'BOGUS' });
    await schema.expectViolation(sql, params, {
      code: INVALID_TEXT,
      message: 'invalid input value for enum workspace_status: "BOGUS"',
    });
  });

  it('has the CardStatus values in ERD order and rejects another value', async () => {
    expect(await schema.enumValues('card_status')).toEqual([...CARD_STATUSES]);
    const workspaceId = await insertWorkspace(schema.client);
    await schema.expectViolation(INSERT_LABEL, [workspaceId, 'BOGUS', 'Bogus'], {
      code: INVALID_TEXT,
      message: 'invalid input value for enum card_status: "BOGUS"',
    });
  });
});

describe('Foreign keys are ON DELETE RESTRICT (ERD §5.1, §3.2 items 7-8, §3.7)', () => {
  it('declares restrict on all four foreign keys', async () => {
    const summarize = async (table: string) =>
      (await schema.constraints(table))
        .filter((constraint) => constraint.contype === 'f')
        .map((constraint) => [
          constraint.name,
          constraint.referencesTable,
          constraint.deleteAction,
        ]);
    expect(await summarize('organizations')).toEqual([
      ['organizations_created_by_user_id_fkey', 'users', 'r'],
    ]);
    expect(await summarize('workspaces')).toEqual([
      ['workspaces_created_by_user_id_fkey', 'users', 'r'],
      ['workspaces_organization_id_fkey', 'organizations', 'r'],
    ]);
    expect(await summarize('workspace_status_labels')).toEqual([
      ['workspace_status_labels_workspace_id_fkey', 'workspaces', 'r'],
    ]);
  });

  it('rejects rows that point at a missing parent', async () => {
    const userId = await insertUser(schema.client);
    const organizationId = await insertOrganization(schema.client);
    await schema.expectViolation(INSERT_ORGANIZATION, [uuidv7(), 'Org', null, uuidv7()], {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'organizations_created_by_user_id_fkey',
    });
    const workspace = (organization: string, user: string): unknown[] => [
      uuidv7(),
      organization,
      'Workspace',
      null,
      'PENDING_ACTIVATION',
      null,
      true,
      null,
      'UTC',
      user,
    ];
    await schema.expectViolation(INSERT_WORKSPACE, workspace(uuidv7(), userId), {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'workspaces_organization_id_fkey',
    });
    await schema.expectViolation(INSERT_WORKSPACE, workspace(organizationId, uuidv7()), {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'workspaces_created_by_user_id_fkey',
    });
    await schema.expectViolation(INSERT_LABEL, [uuidv7(), 'TO_DO', 'To Do'], {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'workspace_status_labels_workspace_id_fkey',
    });
  });

  it('rejects deleting a user that created an organization', async () => {
    const creator = await insertUser(schema.client);
    await insertOrganization(schema.client, { createdByUserId: creator });
    await schema.expectViolation('DELETE FROM users WHERE id = $1', [creator], {
      code: RESTRICT_VIOLATION,
      constraint: 'organizations_created_by_user_id_fkey',
    });
  });

  it('rejects deleting a user whose only link is a workspace they created', async () => {
    const organizationId = await insertOrganization(schema.client);
    const creator = await insertUser(schema.client);
    await insertWorkspace(schema.client, { organizationId, createdByUserId: creator });
    await schema.expectViolation('DELETE FROM users WHERE id = $1', [creator], {
      code: RESTRICT_VIOLATION,
      constraint: 'workspaces_created_by_user_id_fkey',
    });
  });

  it('rejects deleting an organization with a workspace, and a workspace with a label', async () => {
    const workspaceId = await insertWorkspace(schema.client);
    const parent = await schema.client.query<{ organization_id: string }>(
      'SELECT organization_id FROM workspaces WHERE id = $1',
      [workspaceId],
    );
    const organizationId = parent.rows[0]?.organization_id;
    await schema.client.query(INSERT_LABEL, [workspaceId, 'TO_DO', 'To Do']);

    await schema.expectViolation('DELETE FROM organizations WHERE id = $1', [organizationId], {
      code: RESTRICT_VIOLATION,
      constraint: 'workspaces_organization_id_fkey',
    });
    await schema.expectViolation('DELETE FROM workspaces WHERE id = $1', [workspaceId], {
      code: RESTRICT_VIOLATION,
      constraint: 'workspace_status_labels_workspace_id_fkey',
    });
    const remaining = await schema.client.query<{ n: string }>(
      'SELECT (SELECT count(*) FROM organizations) + (SELECT count(*) FROM workspaces) + (SELECT count(*) FROM workspace_status_labels) AS n',
    );
    expect(Number(remaining.rows[0]?.n)).toBe(3);
  });

  it('deletes rows that nothing depends on, children first', async () => {
    const workspaceId = await insertWorkspace(schema.client);
    await schema.client.query(INSERT_LABEL, [workspaceId, 'TO_DO', 'To Do']);
    const parent = await schema.client.query<{ organization_id: string }>(
      'SELECT organization_id FROM workspaces WHERE id = $1',
      [workspaceId],
    );
    const deleteLabel = await schema.client.query('DELETE FROM workspace_status_labels');
    const deleteWorkspace = await schema.client.query('DELETE FROM workspaces WHERE id = $1', [
      workspaceId,
    ]);
    const deleteOrganization = await schema.client.query(
      'DELETE FROM organizations WHERE id = $1',
      [parent.rows[0]?.organization_id],
    );
    expect([deleteLabel.rowCount, deleteWorkspace.rowCount, deleteOrganization.rowCount]).toEqual([
      1, 1, 1,
    ]);
  });
});

describe('Column shape (ERD §2.2)', () => {
  it('has the nullable columns the ERD leaves unconstrained and no others', async () => {
    const nullable = async (table: string) =>
      (await schema.columns(table))
        .filter((column) => column.nullable)
        .map((column) => column.name);
    expect(await nullable('organizations')).toEqual(['description']);
    expect(await nullable('workspaces')).toEqual(
      expect.arrayContaining(['description', 'activated_at', 'first_card_created_at']),
    );
    expect(await nullable('workspaces')).toHaveLength(3);
    expect(await nullable('workspace_status_labels')).toEqual([]);
  });

  it('gives status, review_required and timezone no default, and uses the enum types', async () => {
    const columns = await schema.columns('workspaces');
    const column = (name: string) => columns.find((candidate) => candidate.name === name);
    expect(column('status')).toMatchObject({ type: 'workspace_status', default: null });
    expect(column('review_required')).toMatchObject({ type: 'boolean', default: null });
    expect(column('timezone')).toMatchObject({ type: 'text', default: null });
    const labels = await schema.columns('workspace_status_labels');
    expect(labels.find((candidate) => candidate.name === 'status')).toMatchObject({
      type: 'card_status',
    });
  });
});

describe('Workspace UNIQUE (id, organizationId) (ERD §2.2)', () => {
  it('is a unique index on exactly those columns', async () => {
    const found = (await schema.indexes('workspaces')).filter(
      (index) => index.name === 'workspaces_id_organization_id_key',
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      unique: true,
      primary: false,
      keys: ['id', 'organization_id'],
      predicate: null,
    });
  });

  // PostgreSQL rejects a temporary table that references a permanent one, so the probe is a
  // permanent table created inside a transaction that is rolled back; nothing outlives the test.
  it('works as the target of a composite foreign key that pins a workspace to its organization', async () => {
    const workspaceId = await insertWorkspace(schema.client);
    const parent = await schema.client.query<{ organization_id: string }>(
      'SELECT organization_id FROM workspaces WHERE id = $1',
      [workspaceId],
    );
    const organizationId = parent.rows[0]?.organization_id;
    const otherOrganizationId = await insertOrganization(schema.client);

    await schema.client.query('BEGIN');
    try {
      await schema.client.query(`CREATE TABLE wk_composite_probe (
        id uuid PRIMARY KEY,
        workspace_id uuid NOT NULL,
        organization_id uuid NOT NULL,
        CONSTRAINT wk_composite_probe_workspace_fkey FOREIGN KEY (workspace_id, organization_id)
          REFERENCES workspaces (id, organization_id))`);
      const accepted = await schema.client.query(
        'INSERT INTO wk_composite_probe (id, workspace_id, organization_id) VALUES ($1, $2, $3)',
        [uuidv7(), workspaceId, organizationId],
      );
      expect(accepted.rowCount).toBe(1);
      // A real workspace and a real organization, but not the workspace's own organization.
      await schema.expectViolation(
        'INSERT INTO wk_composite_probe (id, workspace_id, organization_id) VALUES ($1, $2, $3)',
        [uuidv7(), workspaceId, otherOrganizationId],
        { code: FOREIGN_KEY_VIOLATION, constraint: 'wk_composite_probe_workspace_fkey' },
      );
    } finally {
      await schema.client.query('ROLLBACK');
    }
    const left = await schema.client.query<{ probe: string | null }>(
      `SELECT to_regclass('public.wk_composite_probe')::text AS probe`,
    );
    expect(left.rows[0]?.probe).toBeNull();
  });
});

describe('Workspace.reviewRequired freeze trigger (ERD §5.2, FR-11)', () => {
  const FIRST_CARD = new Date('2026-10-01T09:00:00Z');

  it('is one BEFORE UPDATE row trigger on review_required that calls the freeze function', async () => {
    const triggers = await schema.triggers('workspaces');
    expect(triggers).toHaveLength(1);
    expect(triggers[0]).toMatchObject({
      name: 'workspaces_review_required_freeze_trg',
      function: 'workspaces_review_required_freeze',
      enabled: 'O',
    });
    expect(triggers[0]?.definition).toContain('BEFORE UPDATE OF review_required ON');
    expect(triggers[0]?.definition).toContain('FOR EACH ROW');
  });

  it.each([true, false])(
    'rejects changing review_required from %s once first_card_created_at is set',
    async (current) => {
      const workspaceId = await insertWorkspace(schema.client, {
        reviewRequired: current,
        firstCardCreatedAt: FIRST_CARD,
      });
      await schema.expectViolation(
        'UPDATE workspaces SET review_required = $2 WHERE id = $1',
        [workspaceId, !current],
        { code: FROZEN_CODE, message: FROZEN_MESSAGE },
      );
      expect(await reviewRequired(workspaceId)).toBe(current);
    },
  );

  it('rejects the change when other columns are updated in the same statement, and keeps them unchanged', async () => {
    const workspaceId = await insertWorkspace(schema.client, { firstCardCreatedAt: FIRST_CARD });
    await schema.expectViolation(
      `UPDATE workspaces SET review_required = false, name = 'Renamed' WHERE id = $1`,
      [workspaceId],
      { code: FROZEN_CODE, message: FROZEN_MESSAGE },
    );
    const stored = await schema.client.query<{ name: string }>(
      'SELECT name FROM workspaces WHERE id = $1',
      [workspaceId],
    );
    expect(stored.rows[0]?.name).toBe('Test Workspace');
  });

  it('allows changing review_required in both directions while first_card_created_at is empty', async () => {
    const workspaceId = await insertWorkspace(schema.client, { reviewRequired: true });
    await schema.client.query('UPDATE workspaces SET review_required = false WHERE id = $1', [
      workspaceId,
    ]);
    expect(await reviewRequired(workspaceId)).toBe(false);
    await schema.client.query('UPDATE workspaces SET review_required = true WHERE id = $1', [
      workspaceId,
    ]);
    expect(await reviewRequired(workspaceId)).toBe(true);
  });

  it('allows writing the same review_required value after the marker is set', async () => {
    const workspaceId = await insertWorkspace(schema.client, {
      reviewRequired: true,
      firstCardCreatedAt: FIRST_CARD,
    });
    const result = await schema.client.query(
      'UPDATE workspaces SET review_required = true WHERE id = $1',
      [workspaceId],
    );
    expect(result.rowCount).toBe(1);
  });

  it('allows updating every other column after the marker is set', async () => {
    const workspaceId = await insertWorkspace(schema.client, { firstCardCreatedAt: FIRST_CARD });
    const result = await schema.client.query(
      `UPDATE workspaces
          SET name = 'Renamed', description = 'Described', timezone = 'Asia/Jakarta',
              status = 'ACTIVE', activated_at = now(), updated_at = now()
        WHERE id = $1`,
      [workspaceId],
    );
    expect(result.rowCount).toBe(1);
    expect(await reviewRequired(workspaceId)).toBe(true);
  });

  it('allows an insert with the marker already set', async () => {
    const workspaceId = await insertWorkspace(schema.client, {
      reviewRequired: false,
      firstCardCreatedAt: FIRST_CARD,
    });
    expect(await reviewRequired(workspaceId)).toBe(false);
  });

  // The rule reads the row as it was before the update ("once first_card_created_at is set"), so
  // the statement that records the first card may still carry a policy change.
  it('allows one statement that sets the marker and changes review_required', async () => {
    const workspaceId = await insertWorkspace(schema.client, { reviewRequired: true });
    const result = await schema.client.query(
      'UPDATE workspaces SET first_card_created_at = $2, review_required = false WHERE id = $1',
      [workspaceId, FIRST_CARD],
    );
    expect(result.rowCount).toBe(1);
    expect(await reviewRequired(workspaceId)).toBe(false);
    await schema.expectViolation(
      'UPDATE workspaces SET review_required = true WHERE id = $1',
      [workspaceId],
      { code: FROZEN_CODE, message: FROZEN_MESSAGE },
    );
  });
});
