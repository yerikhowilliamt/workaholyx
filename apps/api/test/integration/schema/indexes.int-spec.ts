// B1.11 indexes (ERD §5.4, Q-01 to Q-18, and the foreign-key index rule) in the PostgreSQL catalog.
//
// The ERD §5.4 list and the foreign-key list of ERD §5.4 were approved index by index
// (gate 2). This spec pins them: each approved index is read through `indexes()` by name and checked
// for its key columns in order, uniqueness, access method, predicate text, expression and the full
// `CREATE INDEX` text (which carries `DESC`, because `keys` does not). Then the whole database is
// counted: the non-constraint indexes must be exactly the 29 unique indexes of B1.2 to B1.9 plus the
// 45 below, with no other name and no missing one.
//
// "Non-constraint" means an index that no primary key, unique or exclusion constraint of its own table
// owns. A foreign key also points at an index (`pg_constraint.conindid`), so that column alone does not
// tell an owned index from a free one.
//
// No row is inserted: an index is a catalog object, and query plans belong to the Backend Gate.
import { openSchemaSession, type SchemaSession } from '../../support/schema';
import { connectTestDatabase, type TestDatabase } from '../database';

jest.setTimeout(60_000);

interface ExpectedIndex {
  name: string;
  table: string;
  /** The key columns in order, as `pg_get_indexdef` prints them; an expression is its text. */
  keys: string[];
  /** The key columns that are `DESC`. */
  desc?: string[];
  /** The predicate as `pg_get_expr` prints it, outer parentheses included, else absent. */
  predicate?: string;
  expression?: boolean;
  /** The query or foreign key it serves. */
  serves: string;
}

/** ERD §5.4 Q-IDs that need an index of their own (21), then the 24 foreign-key indexes. */
const NEW_INDEXES: ExpectedIndex[] = [
  // Q-05
  {
    name: 'cards_assignee_user_id_idx',
    table: 'cards',
    keys: ['assignee_user_id'],
    serves: 'Q-05',
  },
  {
    name: 'cards_reviewer_user_id_idx',
    table: 'cards',
    keys: ['reviewer_user_id'],
    serves: 'Q-05',
  },
  // Q-08
  {
    name: 'comments_card_id_created_at_id_idx',
    table: 'comments',
    keys: ['card_id', 'created_at', 'id'],
    serves: 'Q-08',
  },
  // Q-09: the inbox, then the unread partial index with the same key
  {
    name: 'notifications_recipient_user_id_created_at_id_idx',
    table: 'notifications',
    keys: ['recipient_user_id', 'created_at', 'id'],
    desc: ['created_at', 'id'],
    serves: 'Q-09',
  },
  {
    name: 'notifications_recipient_unread_idx',
    table: 'notifications',
    keys: ['recipient_user_id', 'created_at', 'id'],
    desc: ['created_at', 'id'],
    predicate: '(read_at IS NULL)',
    serves: 'Q-09',
  },
  // Q-15
  {
    name: 'operation_receipts_card_id_idx',
    table: 'operation_receipts',
    keys: ['card_id'],
    serves: 'Q-15',
  },
  {
    name: 'operation_receipts_created_at_idx',
    table: 'operation_receipts',
    keys: ['created_at'],
    serves: 'Q-15',
  },
  {
    name: 'jobs_payload_card_id_idx',
    table: 'jobs',
    keys: ["(payload ->> 'cardId'::text)"],
    expression: true,
    serves: 'Q-15',
  },
  // Q-17
  {
    name: 'card_deletion_records_workspace_id_deleted_at_idx',
    table: 'card_deletion_records',
    keys: ['workspace_id', 'deleted_at'],
    serves: 'Q-17',
  },
  // Q-01
  {
    name: 'workspace_memberships_active_user_workspace_idx',
    table: 'workspace_memberships',
    keys: ['user_id', 'workspace_id'],
    predicate: "(status = 'ACTIVE'::membership_status)",
    serves: 'Q-01',
  },
  {
    name: 'organization_memberships_active_user_organization_idx',
    table: 'organization_memberships',
    keys: ['user_id', 'organization_id'],
    predicate: "(status = 'ACTIVE'::membership_status)",
    serves: 'Q-01',
  },
  // Q-02
  {
    name: 'workspace_memberships_active_owner_workspace_idx',
    table: 'workspace_memberships',
    keys: ['workspace_id'],
    predicate: "((status = 'ACTIVE'::membership_status) AND (role = 'OWNER'::role))",
    serves: 'Q-02',
  },
  {
    name: 'organization_memberships_active_owner_organization_idx',
    table: 'organization_memberships',
    keys: ['organization_id'],
    predicate: "((status = 'ACTIVE'::membership_status) AND (role = 'OWNER'::role))",
    serves: 'Q-02',
  },
  // Q-10
  {
    name: 'card_changes_anchor_backlog_idx',
    table: 'card_changes',
    keys: ['persisted_at'],
    predicate: '((dispute_closes_at IS NOT NULL) AND (NOT anchor_verified))',
    serves: 'Q-10',
  },
  // Q-11
  {
    name: 'card_changes_open_dispute_closes_at_idx',
    table: 'card_changes',
    keys: ['dispute_closes_at'],
    predicate: "(finality = 'OPEN'::change_finality)",
    serves: 'Q-11',
  },
  // Q-12
  {
    name: 'attachments_removed_change_id_removed_idx',
    table: 'attachments',
    keys: ['removed_change_id'],
    predicate: "(state = 'REMOVED'::attachment_state)",
    serves: 'Q-12',
  },
  {
    name: 'attachments_card_id_removed_idx',
    table: 'attachments',
    keys: ['card_id'],
    predicate: "(state = 'REMOVED'::attachment_state)",
    serves: 'Q-12',
  },
  // Q-13
  {
    name: 'attachments_card_id_active_idx',
    table: 'attachments',
    keys: ['card_id'],
    predicate: "(state = 'ACTIVE'::attachment_state)",
    serves: 'Q-13',
  },
  // Q-14
  {
    name: 'jobs_run_after_claimable_idx',
    table: 'jobs',
    keys: ['run_after'],
    predicate: "(status = ANY (ARRAY['PENDING'::job_status, 'FAILED_RETRYABLE'::job_status]))",
    serves: 'Q-14',
  },
  // Q-16
  {
    name: 'invitations_email_pending_idx',
    table: 'invitations',
    keys: ['email'],
    predicate: "(status = 'PENDING'::invitation_status)",
    serves: 'Q-16',
  },
  // Q-18
  {
    name: 'organization_memberships_ended_latest_idx',
    table: 'organization_memberships',
    keys: ['organization_id', 'user_id', 'ended_at'],
    desc: ['ended_at'],
    predicate: "(status = 'ENDED'::membership_status)",
    serves: 'Q-18',
  },
  // Foreign-key indexes of the card subtree (ERD §5.4)
  fk('card_changes', 'comment_id'),
  fk('card_changes', 'decision_id'),
  fk('card_changes', 'attachment_id'),
  fk('card_changes', 'superseded_by_change_id'),
  fk('card_assignment_changes', 'during_case_id'),
  fk('upload_attempts', 'card_id'),
  fk('attachments', 'added_change_id'),
  fk('attachments', 'card_id'),
  fk('attachments', 'removed_change_id'),
  fk('dispute_cases', 'card_id'),
  fk('dispute_handler_events', 'case_id'),
  fk('dispute_objections', 'case_id'),
  fk('dispute_objections', 'target_change_id'),
  fk('dispute_evidence', 'attachment_id'),
  fk('dispute_evidence', 'card_change_id'),
  fk('dispute_evidence', 'comment_version_id'),
  fk('dispute_evidence', 'objection_id'),
  fk('dispute_objection_outcomes', 'decision_id'),
  fk('dispute_objection_outcomes', 'resulting_change_id'),
  fk('card_deletion_requests', 'card_id'),
  fk('card_deletion_requests', 'rejected_by_decision_id'),
  fk('notifications', 'card_id'),
  fk('notifications', 'card_change_id'),
  fk('notifications', 'dispute_case_id'),
];

/** A single-column foreign-key index named by Prisma's `<table>_<column>_idx` convention. */
function fk(table: string, column: string): ExpectedIndex {
  return {
    name: `${table}_${column}_idx`,
    table,
    keys: [column],
    serves: `FK ${table}.${column}`,
  };
}

/** The unique indexes B1.2 to B1.9 created. They are listed so the count below is exact. */
const EXISTING_UNIQUE_INDEXES: { table: string; names: string[] }[] = [
  {
    table: 'attachments',
    names: ['attachments_object_key_key', 'attachments_upload_attempt_id_key'],
  },
  { table: 'auth_tokens', names: ['auth_tokens_token_verifier_key'] },
  { table: 'boards', names: ['boards_id_workspace_id_key'] },
  {
    table: 'card_changes',
    names: ['card_changes_card_id_sequence_key', 'card_changes_comment_version_id_key'],
  },
  {
    table: 'card_deletion_requests',
    names: ['card_deletion_requests_card_id_active_key', 'card_deletion_requests_change_id_key'],
  },
  { table: 'cards', names: ['cards_outcome_change_id_key'] },
  { table: 'comment_versions', names: ['comment_versions_comment_id_version_no_key'] },
  { table: 'dispute_cases', names: ['dispute_cases_card_id_open_key'] },
  { table: 'dispute_decisions', names: ['dispute_decisions_case_id_key'] },
  {
    table: 'google_identities',
    names: ['google_identities_provider_subject_key', 'google_identities_user_id_key'],
  },
  {
    table: 'invitations',
    names: [
      'invitations_pending_scope_email_role_key',
      'invitations_replaces_invitation_id_key',
      'invitations_token_verifier_key',
    ],
  },
  { table: 'jobs', names: ['jobs_idempotency_key_key'] },
  { table: 'membership_events', names: ['membership_events_invitation_id_key'] },
  { table: 'notifications', names: ['notifications_recipient_user_id_dedupe_key_key'] },
  {
    table: 'organization_memberships',
    names: [
      'organization_memberships_accepted_invitation_id_key',
      'organization_memberships_current_episode_key',
      'organization_memberships_id_organization_id_user_id_key',
    ],
  },
  { table: 'sessions', names: ['sessions_token_verifier_key'] },
  { table: 'upload_attempts', names: ['upload_attempts_temp_object_key_key'] },
  { table: 'users', names: ['users_email_key'] },
  {
    table: 'workspace_memberships',
    names: [
      'workspace_memberships_accepted_invitation_id_key',
      'workspace_memberships_current_episode_key',
    ],
  },
  { table: 'workspaces', names: ['workspaces_id_organization_id_key'] },
];

const EXISTING_COUNT = 29;
const NEW_COUNT = 45;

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

/** The expected `CREATE INDEX` text: `DESC` and the predicate are part of it. */
function expectedDefinition(index: ExpectedIndex): string {
  const columns = index.keys
    .map((key) => (index.desc?.includes(key) ? `${key} DESC` : key))
    .join(', ');
  const where = index.predicate === undefined ? '' : ` WHERE ${index.predicate}`;
  const keyList = index.expression ? `(${columns})` : columns;
  return `CREATE INDEX ${index.name} ON public.${index.table} USING btree (${keyList})${where}`;
}

/** Every index of the public schema that no constraint of its own table owns, by name. */
async function freeIndexNames(): Promise<string[]> {
  const result = await schema.client.query<{ relname: string }>(
    `SELECT ic.relname::text AS relname
       FROM pg_index i
       JOIN pg_class ic ON ic.oid = i.indexrelid
       JOIN pg_class t ON t.oid = i.indrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public'
        AND NOT EXISTS (
              SELECT 1 FROM pg_constraint k
               WHERE k.conindid = i.indexrelid
                 AND k.conrelid = i.indrelid
                 AND k.contype IN ('p', 'u', 'x'))
      ORDER BY ic.relname`,
  );
  return result.rows.map((row) => row.relname);
}

describe('the approved indexes (ERD §5.4 and ERD §5.4)', () => {
  it('lists 45 new indexes with distinct names', () => {
    expect(NEW_INDEXES).toHaveLength(NEW_COUNT);
    expect(new Set(NEW_INDEXES.map((index) => index.name)).size).toBe(NEW_COUNT);
  });

  it.each(NEW_INDEXES.map((index) => [index.name, index] as const))(
    '%s exists with the approved shape',
    async (_name, expected) => {
      const found = (await schema.indexes(expected.table)).find((i) => i.name === expected.name);
      expect({ name: expected.name, found: found !== undefined }).toEqual({
        name: expected.name,
        found: true,
      });
      if (found === undefined) return;
      expect({
        method: found.method,
        unique: found.unique,
        primary: found.primary,
        keys: found.keys,
        hasExpressions: found.hasExpressions,
        predicate: found.predicate,
        definition: found.definition,
      }).toEqual({
        method: 'btree',
        unique: false,
        primary: false,
        keys: expected.keys,
        hasExpressions: expected.expression ?? false,
        predicate: expected.predicate ?? null,
        definition: expectedDefinition(expected),
      });
    },
  );

  it('serves every ERD §5.4 query that a unique does not already provide', () => {
    const served = new Set(
      NEW_INDEXES.map((index) => index.serves).filter((s) => s.startsWith('Q-')),
    );
    // Q-03, Q-04, Q-06 and Q-07 are provided by uniques and add no index.
    const queries = Array.from({ length: 18 }, (_, i) => `Q-${String(i + 1).padStart(2, '0')}`);
    const providedByUniques = ['Q-03', 'Q-04', 'Q-06', 'Q-07'];
    expect(queries.filter((q) => !served.has(q) && !providedByUniques.includes(q))).toEqual([]);
    expect(providedByUniques.filter((q) => served.has(q))).toEqual([]);
  });
});

describe('the unique indexes that already exist', () => {
  it('lists 29 of them', () => {
    expect(EXISTING_UNIQUE_INDEXES.flatMap((entry) => entry.names)).toHaveLength(EXISTING_COUNT);
  });

  it.each(EXISTING_UNIQUE_INDEXES.map((entry) => [entry.table, entry] as const))(
    '%s keeps its unique indexes',
    async (_table, entry) => {
      const indexes = await schema.indexes(entry.table);
      for (const name of entry.names) {
        const found = indexes.find((index) => index.name === name);
        expect({ name, unique: found?.unique, primary: found?.primary }).toEqual({
          name,
          unique: true,
          primary: false,
        });
      }
    },
  );
});

describe('no other index exists', () => {
  it('holds exactly the 29 unique indexes and the 45 approved ones outside the constraints', async () => {
    const expected = [
      ...EXISTING_UNIQUE_INDEXES.flatMap((entry) => entry.names),
      ...NEW_INDEXES.map((index) => index.name),
    ].sort();
    const actual = await freeIndexNames();
    expect({
      count: actual.length,
      missing: expected.filter((name) => !actual.includes(name)),
      extra: actual.filter((name) => !expected.includes(name)),
    }).toEqual({ count: EXISTING_COUNT + NEW_COUNT, missing: [], extra: [] });
    expect(actual).toEqual(expected);
  });

  it('has no index that is invalid or not ready', async () => {
    const result = await schema.client.query<{ relname: string }>(
      `SELECT ic.relname::text AS relname
         FROM pg_index i
         JOIN pg_class ic ON ic.oid = i.indexrelid
         JOIN pg_class t ON t.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public' AND NOT (i.indisvalid AND i.indisready)
        ORDER BY 1`,
    );
    expect(result.rows).toEqual([]);
  });
});

describe('the foreign-key index rule (ERD §5.4)', () => {
  it('leads every card-subtree CASCADE foreign key with a full index', async () => {
    const tables = await schema.client.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
          AND table_name <> '_prisma_migrations'
        ORDER BY table_name`,
    );
    let cascadeKeys = 0;
    const unindexed: string[] = [];
    for (const { table_name: table } of tables.rows) {
      const indexes = await schema.indexes(table);
      for (const constraint of await schema.constraints(table)) {
        if (constraint.contype !== 'f' || constraint.deleteAction !== 'c') continue;
        cascadeKeys += 1;
        // A partial or expression index cannot serve a cascade over every row.
        const led = indexes.some(
          (index) =>
            index.predicate === null &&
            !index.hasExpressions &&
            index.keys[0] === constraint.columns[0],
        );
        if (!led) unindexed.push(`${table}.${constraint.name}`);
      }
    }
    expect(cascadeKeys).toBe(35);
    expect(unindexed).toEqual([]);
  });
});
