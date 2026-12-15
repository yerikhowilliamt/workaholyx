// B1.10 card-subtree purge and foreign key behavior (ERD §5.1) on real PostgreSQL.
//
// ERD §5.1: users, organizations, workspaces and boards are never deleted, so every foreign key to
// them is ON DELETE RESTRICT. The card subtree (the fifteen tables below, plus Card itself as the
// root) is purged as a unit: every foreign key between two of those tables is ON DELETE CASCADE
// DEFERRABLE INITIALLY DEFERRED, so the cycles (Card.outcomeChangeId, CardChange.decisionId,
// CardChange.supersededByChangeId) can be inserted and deleted in one transaction in any order.
// OperationReceipt.cardId, OperationReceipt.targetId, CardDeletionRecord.cardId and job payloads
// have no foreign key, so a purge leaves them alone.
//
// Three groups of tests:
//   - the purge: one card with a row in every subtree table is deleted in one transaction, and after
//     COMMIT every subtree table is empty while every other table keeps its row count;
//   - RESTRICT: deleting a referenced user, organization, workspace or board is rejected. PostgreSQL
//     reports ON DELETE RESTRICT as SQLSTATE 23001 (restrict_violation); 23503 is what a NO ACTION
//     or a deferred foreign key reports, so the code and `confdeltype = 'r'` together prove RESTRICT;
//   - the catalog: every foreign key in the schema is read through `constraints()` and classified
//     by its two tables, not by a list of names.
import {
  insertBoard,
  insertCardDeletionRecord,
  insertCardSubtree,
  insertOrganization,
  insertWorkspace,
} from '../../support/fixtures';
import { openSchemaSession, type ConstraintInfo, type SchemaSession } from '../../support/schema';
import { connectTestDatabase, type TestDatabase } from '../database';

jest.setTimeout(60_000);

const RESTRICT_VIOLATION = '23001';

/** The fifteen tables ERD §5.1 names as members of the card subtree. */
const SUBTREE_TABLES = [
  'card_changes',
  'card_field_changes',
  'card_assignment_changes',
  'comments',
  'comment_versions',
  'upload_attempts',
  'attachments',
  'dispute_cases',
  'dispute_handler_events',
  'dispute_objections',
  'dispute_evidence',
  'dispute_decisions',
  'dispute_objection_outcomes',
  'card_deletion_requests',
  'notifications',
];

/** Card is the root of the subtree: the cycle foreign key `cards.outcome_change_id` belongs to it. */
const SUBTREE_AND_ROOT = ['cards', ...SUBTREE_TABLES];

/** What `insertCardSubtree` puts in the subtree: eight changes, one row in each other table. */
const SUBTREE_ROWS: Record<string, number> = {
  cards: 1,
  card_changes: 8,
  card_field_changes: 1,
  card_assignment_changes: 1,
  comments: 1,
  comment_versions: 1,
  upload_attempts: 1,
  attachments: 1,
  dispute_cases: 1,
  dispute_handler_events: 1,
  dispute_objections: 1,
  dispute_evidence: 1,
  dispute_decisions: 1,
  dispute_objection_outcomes: 1,
  card_deletion_requests: 1,
  notifications: 1,
};

/** Rows the fixture puts outside the subtree in tables that a purge must not touch. */
const OUTSIDE_ROWS: Record<string, number> = {
  organizations: 1,
  workspaces: 1,
  boards: 1,
  operation_receipts: 1,
  jobs: 1,
  card_deletion_records: 1,
};

/** The size of the schema at B10.8: 84 foreign keys, 35 inside the subtree and 49 outside. */
const FOREIGN_KEYS = { total: 84, subtree: 35, restrict: 49 };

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

async function tableNames(): Promise<string[]> {
  const result = await schema.client.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
        AND table_name <> '_prisma_migrations'
      ORDER BY table_name`,
  );
  return result.rows.map((row) => row.table_name);
}

/** The row count of every table of the schema, by table name. */
async function tableCounts(): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of await tableNames()) {
    const result = await schema.client.query<{ n: string }>(
      `SELECT count(*) AS n FROM ${schema.client.escapeIdentifier(table)}`,
    );
    counts[table] = Number(result.rows[0]?.n);
  }
  return counts;
}

/** Runs `body` between BEGIN and COMMIT, and rolls back if it throws. */
async function inTransaction(body: () => Promise<void>): Promise<void> {
  await schema.client.query('BEGIN');
  try {
    await body();
    await schema.client.query('COMMIT');
  } catch (error: unknown) {
    await schema.client.query('ROLLBACK');
    throw error;
  }
}

async function exists(table: string, id: string): Promise<boolean> {
  const result = await schema.client.query(
    `SELECT 1 FROM ${schema.client.escapeIdentifier(table)} WHERE id = $1`,
    [id],
  );
  return result.rowCount === 1;
}

function pick(
  counts: Record<string, number>,
  tables: string[],
): Record<string, number | undefined> {
  return Object.fromEntries(tables.map((table) => [table, counts[table]]));
}

describe('the card subtree fixture', () => {
  it('commits one card with a row in every subtree table, closing the three cycles at COMMIT', async () => {
    const fixture = await insertCardSubtree(schema.client);
    const counts = await tableCounts();

    expect(pick(counts, SUBTREE_AND_ROOT)).toEqual(SUBTREE_ROWS);
    expect(pick(counts, Object.keys(OUTSIDE_ROWS))).toEqual(OUTSIDE_ROWS);

    // Cycle 1: the card's outcome is its CANCELLED change.
    const card = await schema.client.query<{ outcome_change_id: string; status: string }>(
      'SELECT outcome_change_id, status FROM cards WHERE id = $1',
      [fixture.cardId],
    );
    expect(card.rows).toEqual([
      { outcome_change_id: fixture.changeIds.cancelled, status: 'CANCELLED' },
    ]);
    // Cycle 2: the resolution change carries the decision.
    const resolution = await schema.client.query<{ decision_id: string }>(
      'SELECT decision_id FROM card_changes WHERE id = $1',
      [fixture.changeIds.resolutionApplied],
    );
    expect(resolution.rows).toEqual([{ decision_id: fixture.decisionId }]);
    // Cycle 3: the edited change is superseded by the resolution change.
    const superseded = await schema.client.query<{ superseded_by_change_id: string }>(
      'SELECT superseded_by_change_id FROM card_changes WHERE id = $1',
      [fixture.changeIds.metadataEdited],
    );
    expect(superseded.rows).toEqual([
      { superseded_by_change_id: fixture.changeIds.resolutionApplied },
    ]);
    // The assignment change points to the case that was inserted after it.
    const assignment = await schema.client.query<{ during_case_id: string }>(
      'SELECT during_case_id FROM card_assignment_changes WHERE change_id = $1',
      [fixture.changeIds.assignmentReplaced],
    );
    expect(assignment.rows).toEqual([{ during_case_id: fixture.caseId }]);
  });
});

describe('purge of a card subtree (ERD §5.1)', () => {
  it('deletes the card in one transaction and, after COMMIT, leaves no subtree row and every other table unchanged', async () => {
    const { cardId } = await insertCardSubtree(schema.client);
    const before = await tableCounts();
    expect(pick(before, SUBTREE_AND_ROOT)).toEqual(SUBTREE_ROWS);

    let deleted: number | null = null;
    await inTransaction(async () => {
      const result = await schema.client.query('DELETE FROM cards WHERE id = $1', [cardId]);
      deleted = result.rowCount;
    });
    expect(deleted).toBe(1);

    const after = await tableCounts();
    const zeros = Object.fromEntries(SUBTREE_AND_ROOT.map((table) => [table, 0]));
    expect(pick(after, SUBTREE_AND_ROOT)).toEqual(zeros);
    // Every table that is not in the subtree keeps the count it had: users, organization,
    // workspace, board, receipt, job and deletion record among them.
    expect(after).toEqual({ ...before, ...zeros });
    expect(pick(after, Object.keys(OUTSIDE_ROWS))).toEqual(OUTSIDE_ROWS);
    expect(after.users).toBeGreaterThan(0);
    expect(after.users).toBe(before.users);
  });

  it('keeps the receipt, the job and the deletion record that name the purged card', async () => {
    const fixture = await insertCardSubtree(schema.client);
    await schema.client.query('DELETE FROM cards WHERE id = $1', [fixture.cardId]);

    const receipt = await schema.client.query(
      'SELECT 1 FROM operation_receipts WHERE card_id = $1',
      [fixture.cardId],
    );
    const job = await schema.client.query("SELECT 1 FROM jobs WHERE payload->>'cardId' = $1", [
      fixture.cardId,
    ]);
    const record = await schema.client.query(
      'SELECT 1 FROM card_deletion_records WHERE card_id = $1',
      [fixture.cardId],
    );
    expect([receipt.rowCount, job.rowCount, record.rowCount]).toEqual([1, 1, 1]);
  });

  it('purges one card and leaves the subtree of another card complete', async () => {
    const purged = await insertCardSubtree(schema.client);
    const kept = await insertCardSubtree(schema.client);

    await inTransaction(async () => {
      await schema.client.query('DELETE FROM cards WHERE id = $1', [purged.cardId]);
    });

    const after = await tableCounts();
    expect(pick(after, SUBTREE_AND_ROOT)).toEqual(SUBTREE_ROWS);
    const remaining = await schema.client.query<{ id: string }>('SELECT id FROM cards');
    expect(remaining.rows).toEqual([{ id: kept.cardId }]);
  });
});

describe('ON DELETE RESTRICT (ERD §5.1)', () => {
  it('rejects deleting the user who is the card assignee', async () => {
    const { assigneeUserId, cardId } = await insertCardSubtree(schema.client);
    await schema.expectViolation('DELETE FROM users WHERE id = $1', [assigneeUserId], {
      code: RESTRICT_VIOLATION,
      constraint: 'cards_assignee_user_id_fkey',
    });
    expect(await exists('users', assigneeUserId)).toBe(true);
    expect(await exists('cards', cardId)).toBe(true);
  });

  it('rejects deleting the organization that has a workspace', async () => {
    const { organizationId, workspaceId } = await insertCardSubtree(schema.client);
    await schema.expectViolation('DELETE FROM organizations WHERE id = $1', [organizationId], {
      code: RESTRICT_VIOLATION,
      constraint: 'workspaces_organization_id_fkey',
    });
    expect(await exists('organizations', organizationId)).toBe(true);
    expect(await exists('workspaces', workspaceId)).toBe(true);
  });

  it('rejects deleting the board that has a card', async () => {
    const { boardId, cardId } = await insertCardSubtree(schema.client);
    await schema.expectViolation('DELETE FROM boards WHERE id = $1', [boardId], {
      code: RESTRICT_VIOLATION,
      constraint: 'cards_board_id_workspace_id_fkey',
    });
    expect(await exists('boards', boardId)).toBe(true);
    expect(await exists('cards', cardId)).toBe(true);
  });

  it('rejects deleting a workspace that has a board', async () => {
    const organizationId = await insertOrganization(schema.client);
    const workspaceId = await insertWorkspace(schema.client, { organizationId });
    const boardId = await insertBoard(schema.client, { workspaceId });
    await schema.expectViolation('DELETE FROM workspaces WHERE id = $1', [workspaceId], {
      code: RESTRICT_VIOLATION,
      constraint: 'boards_workspace_id_fkey',
    });
    expect(await exists('workspaces', workspaceId)).toBe(true);
    expect(await exists('boards', boardId)).toBe(true);
  });

  it('rejects deleting a workspace that has a deletion record', async () => {
    const workspaceId = await insertWorkspace(schema.client);
    const { cardId } = await insertCardDeletionRecord(schema.client, { workspaceId });
    await schema.expectViolation('DELETE FROM workspaces WHERE id = $1', [workspaceId], {
      code: RESTRICT_VIOLATION,
      constraint: 'card_deletion_records_workspace_id_fkey',
    });
    expect(await exists('workspaces', workspaceId)).toBe(true);
    const record = await schema.client.query(
      'SELECT 1 FROM card_deletion_records WHERE card_id = $1',
      [cardId],
    );
    expect(record.rowCount).toBe(1);
  });
});

describe('foreign keys in the catalog (ERD §5.1)', () => {
  interface ForeignKey extends ConstraintInfo {
    table: string;
  }

  async function foreignKeys(): Promise<ForeignKey[]> {
    const keys: ForeignKey[] = [];
    for (const table of await tableNames()) {
      for (const constraint of await schema.constraints(table)) {
        if (constraint.contype === 'f') keys.push({ ...constraint, table });
      }
    }
    return keys;
  }

  function isSubtreeKey(key: ForeignKey): boolean {
    return (
      SUBTREE_AND_ROOT.includes(key.table) &&
      key.referencesTable !== null &&
      SUBTREE_AND_ROOT.includes(key.referencesTable)
    );
  }

  const label = (key: ForeignKey): string => `${key.table}.${key.name}`;

  it('has the fifteen subtree tables of ERD §5.1 and the root in the schema', async () => {
    const tables = await tableNames();
    expect(SUBTREE_TABLES).toHaveLength(15);
    expect(tables).toEqual(expect.arrayContaining(SUBTREE_AND_ROOT));
  });

  it('reads every foreign key of the schema', async () => {
    const keys = await foreignKeys();
    const subtree = keys.filter(isSubtreeKey);
    expect({
      total: keys.length,
      subtree: subtree.length,
      restrict: keys.length - subtree.length,
    }).toEqual(FOREIGN_KEYS);
    // A foreign key always names its referenced table and at least one column.
    expect(keys.filter((key) => key.referencesTable === null || key.columns.length === 0)).toEqual(
      [],
    );
  });

  it('makes every foreign key between subtree tables CASCADE, DEFERRABLE and INITIALLY DEFERRED', async () => {
    const wrong = (await foreignKeys())
      .filter(isSubtreeKey)
      .filter((key) => key.deleteAction !== 'c' || !key.deferrable || !key.deferred)
      .map(label);
    expect(wrong).toEqual([]);
  });

  it('makes every other foreign key RESTRICT', async () => {
    const wrong = (await foreignKeys())
      .filter((key) => !isSubtreeKey(key))
      .filter((key) => key.deleteAction !== 'r')
      .map(label);
    expect(wrong).toEqual([]);
  });

  it('lets no table outside the subtree reference a card', async () => {
    const outside = (await foreignKeys())
      .filter((key) => key.referencesTable === 'cards' && !SUBTREE_TABLES.includes(key.table))
      .map(label);
    expect(outside).toEqual([]);
  });

  it('includes the three cycle foreign keys among the subtree keys', async () => {
    const keys = (await foreignKeys()).filter(isSubtreeKey);
    const cycles = [
      { table: 'cards', column: 'outcome_change_id', references: 'card_changes' },
      { table: 'card_changes', column: 'decision_id', references: 'dispute_decisions' },
      { table: 'card_changes', column: 'superseded_by_change_id', references: 'card_changes' },
    ];
    for (const cycle of cycles) {
      const found = keys.filter(
        (key) =>
          key.table === cycle.table &&
          key.referencesTable === cycle.references &&
          key.columns.length === 1 &&
          key.columns[0] === cycle.column,
      );
      expect({ cycle: `${cycle.table}.${cycle.column}`, found: found.length }).toEqual({
        cycle: `${cycle.table}.${cycle.column}`,
        found: 1,
      });
    }
  });
});
