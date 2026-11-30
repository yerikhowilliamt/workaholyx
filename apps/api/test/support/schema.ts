// Schema test support: a raw `pg` connection to the worker's database, a violation assertion and
// readers for the PostgreSQL catalog. Schema tests insert rows with SQL and check what PostgreSQL
// itself reports: the SQLSTATE and the constraint name (or the trigger's message) of a rejected
// write, and the shape of the migrated schema. Raw `pg` is used because with Prisma's driver
// adapter the SQLSTATE is nested (in `meta.driverAdapterError.cause.originalCode`) and the
// constraint name is not reliable.
//
//   let db: TestDatabase;
//   let schema: SchemaSession;
//   beforeAll(async () => {
//     db = await connectTestDatabase();
//     schema = await openSchemaSession(db);
//   });
//   afterAll(async () => {
//     await schema.close();
//     await db.disconnect();
//   });
//   beforeEach(() => db.reset());
//
//   it('rejects a blank name and accepts a valid one', async () => {
//     await schema.expectViolation(
//       'INSERT INTO harness_counters (id, name) VALUES ($1, $2)',
//       [uuidv7(), '   '],
//       { code: '23514', constraint: 'harness_counters_name_nonblank' },
//     );
//     await schema.client.query('INSERT INTO harness_counters (id, name) VALUES ($1, $2)', [uuidv7(), 'ok']);
//   });
//
// The session is one connection and every statement runs on its own, in autocommit. A deferred
// constraint is therefore checked when that statement commits, inside the same call, and a failed
// statement leaves the connection usable. A test that needs several statements in one
// transaction uses `schema.client` directly.
//
// The readers cover the `public` schema. Each throws for a table or type that does not exist, so
// a misspelled name can never pass as "no trigger" or "no index".
import { Client, DatabaseError } from 'pg';
import type { TestDatabase } from '../integration/database';

/** What a rejected write must report: its SQLSTATE and exactly one of constraint or message. */
export type ExpectedViolation =
  | { code: string; constraint: string; message?: never }
  | { code: string; message: string; constraint?: never };

/** What PostgreSQL reported for a rejected write that matched the expectation. */
export interface Violation {
  code: string;
  constraint: string | null;
  message: string;
}

export interface ColumnInfo {
  name: string;
  /** `data_type`, or the type name (`udt_name`) for enums and extension types such as citext. */
  type: string;
  nullable: boolean;
  /** The default expression as PostgreSQL prints it, or null. */
  default: string | null;
  maxLength: number | null;
}

export interface ConstraintInfo {
  name: string;
  /** `pg_constraint.contype`: `p` primary key, `u` unique, `f` foreign key, `c` check, `x` exclusion. */
  contype: string;
  columns: string[];
  definition: string;
  deferrable: boolean;
  deferred: boolean;
  /** `pg_constraint.confdeltype` for a foreign key (`a` no action, `r` restrict, `c` cascade, `n` set null, `d` set default), else null. */
  deleteAction: string | null;
  /** The referenced table of a foreign key, else null. */
  referencesTable: string | null;
}

export interface IndexInfo {
  name: string;
  unique: boolean;
  primary: boolean;
  method: string;
  /** The key columns in order; an expression key is its expression text. */
  keys: string[];
  hasExpressions: boolean;
  /** The `WHERE` of a partial index, else null. */
  predicate: string | null;
  definition: string;
}

export interface TriggerInfo {
  name: string;
  function: string;
  /** `pg_trigger.tgenabled`: `O` enabled, `D` disabled, `R` replica only, `A` always. */
  enabled: string;
  definition: string;
}

export interface SchemaSession {
  /** The raw connection, for the statements a test runs itself. */
  readonly client: Client;
  /**
   * Runs one statement and fails unless PostgreSQL rejects it with `expected.code` and either the
   * constraint named `expected.constraint` or the message `expected.message` (a trigger's
   * `RAISE EXCEPTION`). Both comparisons are exact. A statement that succeeds fails the check.
   */
  expectViolation(sql: string, params: unknown[], expected: ExpectedViolation): Promise<Violation>;
  columns(table: string): Promise<ColumnInfo[]>;
  /** Constraints ordered by name. NOT NULL constraints (`contype = 'n'`, PostgreSQL 18) are left out: `columns` reports nullability. */
  constraints(table: string): Promise<ConstraintInfo[]>;
  indexes(table: string): Promise<IndexInfo[]>;
  /** User triggers ordered by name; the internal triggers behind foreign keys are left out. */
  triggers(table: string): Promise<TriggerInfo[]>;
  /** The labels of an enum in declaration order. */
  enumValues(type: string, schema?: string): Promise<string[]>;
  /** Ends the connection; calling it again does nothing. */
  close(): Promise<void>;
}

const APPLICATION_NAME = 'workaholyx-schema-test';

/** Opens a raw connection to the database `db` points at; close it with the test. */
export async function openSchemaSession(db: Pick<TestDatabase, 'url'>): Promise<SchemaSession> {
  const client = new Client({ connectionString: db.url, application_name: APPLICATION_NAME });
  await client.connect();
  let closed = false;

  async function rows<R extends object>(sql: string, params: unknown[] = []): Promise<R[]> {
    const result = await client.query<R & Record<string, unknown>>(sql, params);
    return result.rows;
  }

  async function requireTable(table: string): Promise<void> {
    const found = await rows(
      `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = $1 AND c.relkind IN ('r', 'p')`,
      [table],
    );
    if (found.length === 0) throw new Error(`Table "${table}" does not exist in schema public`);
  }

  return {
    client,

    async expectViolation(sql, params, expected) {
      if ((expected.constraint === undefined) === (expected.message === undefined)) {
        throw new Error('expectViolation: give exactly one of `constraint` or `message`');
      }
      let caught: unknown;
      try {
        await client.query(sql, params);
      } catch (error: unknown) {
        caught = error;
      }
      const wanted =
        expected.constraint === undefined
          ? `message "${expected.message}"`
          : `constraint "${expected.constraint}"`;
      if (caught === undefined) {
        throw new Error(
          `expectViolation: statement succeeded, expected SQLSTATE ${expected.code} with ${wanted}`,
        );
      }
      // Anything but a PostgreSQL error (a dropped connection, for example) is not a violation.
      if (!(caught instanceof DatabaseError)) {
        throw caught instanceof Error
          ? caught
          : new Error('expectViolation: a non-Error value was thrown', { cause: caught });
      }
      const actual: Violation = {
        code: caught.code ?? '',
        constraint: caught.constraint ?? null,
        message: caught.message,
      };
      const reported = `SQLSTATE ${actual.code}, constraint ${JSON.stringify(actual.constraint)}, message "${actual.message}"`;
      if (actual.code !== expected.code) {
        throw new Error(
          `expectViolation: expected SQLSTATE ${expected.code} but PostgreSQL raised ${reported}`,
        );
      }
      if (expected.constraint !== undefined && actual.constraint !== expected.constraint) {
        throw new Error(
          `expectViolation: expected constraint "${expected.constraint}" but PostgreSQL named ${reported}`,
        );
      }
      if (expected.message !== undefined && actual.message !== expected.message) {
        throw new Error(
          `expectViolation: expected message "${expected.message}" but PostgreSQL raised ${reported}`,
        );
      }
      return actual;
    },

    async columns(table) {
      await requireTable(table);
      const found = await rows<{
        column_name: string;
        data_type: string;
        udt_name: string;
        is_nullable: string;
        column_default: string | null;
        character_maximum_length: number | null;
      }>(
        `SELECT column_name, data_type, udt_name, is_nullable, column_default, character_maximum_length
           FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = $1
          ORDER BY ordinal_position`,
        [table],
      );
      return found.map((column) => ({
        name: column.column_name,
        type: column.data_type === 'USER-DEFINED' ? column.udt_name : column.data_type,
        nullable: column.is_nullable === 'YES',
        default: column.column_default,
        maxLength: column.character_maximum_length,
      }));
    },

    async constraints(table) {
      await requireTable(table);
      const found = await rows<{
        conname: string;
        contype: string;
        definition: string;
        condeferrable: boolean;
        condeferred: boolean;
        confdeltype: string | null;
        columns: string[];
        references_table: string | null;
      }>(
        `SELECT c.conname::text AS conname, c.contype::text AS contype,
                pg_get_constraintdef(c.oid) AS definition, c.condeferrable, c.condeferred,
                NULLIF(c.confdeltype, ' ')::text AS confdeltype,
                ARRAY(SELECT a.attname::text
                        FROM unnest(c.conkey) WITH ORDINALITY k(num, ord)
                        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.num
                       ORDER BY k.ord) AS columns,
                CASE WHEN c.contype = 'f' THEN c.confrelid::regclass::text END AS references_table
           FROM pg_constraint c
          WHERE c.conrelid = to_regclass(format('public.%I', $1::text)) AND c.contype <> 'n'
          ORDER BY c.conname`,
        [table],
      );
      return found.map((constraint) => ({
        name: constraint.conname,
        contype: constraint.contype,
        columns: constraint.columns,
        definition: constraint.definition,
        deferrable: constraint.condeferrable,
        deferred: constraint.condeferred,
        deleteAction: constraint.confdeltype,
        referencesTable: constraint.references_table,
      }));
    },

    async indexes(table) {
      await requireTable(table);
      const found = await rows<{
        relname: string;
        indisunique: boolean;
        indisprimary: boolean;
        amname: string;
        keys: string[];
        has_expressions: boolean;
        predicate: string | null;
        definition: string;
      }>(
        `SELECT ic.relname::text AS relname, i.indisunique, i.indisprimary, am.amname::text AS amname,
                ARRAY(SELECT pg_get_indexdef(i.indexrelid, k, true)
                        FROM generate_series(1, i.indnkeyatts::int) k ORDER BY k) AS keys,
                i.indexprs IS NOT NULL AS has_expressions,
                pg_get_expr(i.indpred, i.indrelid) AS predicate,
                pg_get_indexdef(i.indexrelid) AS definition
           FROM pg_index i
           JOIN pg_class ic ON ic.oid = i.indexrelid
           JOIN pg_am am ON am.oid = ic.relam
          WHERE i.indrelid = to_regclass(format('public.%I', $1::text))
          ORDER BY ic.relname`,
        [table],
      );
      return found.map((index) => ({
        name: index.relname,
        unique: index.indisunique,
        primary: index.indisprimary,
        method: index.amname,
        keys: index.keys,
        hasExpressions: index.has_expressions,
        predicate: index.predicate,
        definition: index.definition,
      }));
    },

    async triggers(table) {
      await requireTable(table);
      const found = await rows<{
        tgname: string;
        proname: string;
        tgenabled: string;
        definition: string;
      }>(
        `SELECT t.tgname::text AS tgname, p.proname::text AS proname, t.tgenabled::text AS tgenabled,
                pg_get_triggerdef(t.oid) AS definition
           FROM pg_trigger t
           JOIN pg_proc p ON p.oid = t.tgfoid
          WHERE t.tgrelid = to_regclass(format('public.%I', $1::text)) AND NOT t.tgisinternal
          ORDER BY t.tgname`,
        [table],
      );
      return found.map((trigger) => ({
        name: trigger.tgname,
        function: trigger.proname,
        enabled: trigger.tgenabled,
        definition: trigger.definition,
      }));
    },

    async enumValues(type, schema = 'public') {
      const found = await rows<{ enumlabel: string }>(
        `SELECT e.enumlabel::text AS enumlabel
           FROM pg_enum e
           JOIN pg_type t ON t.oid = e.enumtypid
           JOIN pg_namespace n ON n.oid = t.typnamespace
          WHERE n.nspname = $2 AND t.typname = $1
          ORDER BY e.enumsortorder`,
        [type, schema],
      );
      if (found.length === 0) throw new Error(`Enum "${schema}"."${type}" does not exist`);
      return found.map((value) => value.enumlabel);
    },

    async close() {
      if (closed) return;
      closed = true;
      await client.end();
    },
  };
}
