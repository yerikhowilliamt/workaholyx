// Self-test of the schema test support (test/support/schema.ts) on real PostgreSQL. The only
// schema objects used are the B0 harness table `harness_counters` and its check
// `harness_counters_name_nonblank`; the rest are statements that create nothing persistent: a
// `DO` block that raises an error, and one enum in the session's own temporary schema, which
// PostgreSQL drops when the connection ends.
import { uuidv7 } from '../../../src/common/ids/uuidv7';
import { openSchemaSession, type SchemaSession } from '../../support/schema';
import { connectTestDatabase, type TestDatabase } from '../database';

jest.setTimeout(30_000);

const INSERT = 'INSERT INTO harness_counters (id, name) VALUES ($1, $2)';
const BLANK_NAME = '   ';
const CHECK = 'harness_counters_name_nonblank';
const RAISE_PROBE = `DO $$ BEGIN RAISE EXCEPTION 'schema support probe' USING ERRCODE = 'P0001'; END $$`;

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

async function harnessRowCount(): Promise<number> {
  const result = await schema.client.query<{ count: string }>(
    'SELECT count(*) FROM harness_counters',
  );
  return Number(result.rows[0]?.count);
}

describe('openSchemaSession', () => {
  it('connects to the worker database that TestDatabase points at', async () => {
    const result = await schema.client.query<{ name: string }>('SELECT current_database() AS name');
    expect(result.rows[0]?.name).toBe(db.name);
  });

  it('closes the connection, and closing again does nothing', async () => {
    const extra = await openSchemaSession(db);
    await extra.client.query('SELECT 1');
    await extra.close();
    await expect(extra.client.query('SELECT 1')).rejects.toThrow();
    await expect(extra.close()).resolves.toBeUndefined();
  });
});

describe('expectViolation: passes', () => {
  it('on the right SQLSTATE and constraint of a check', async () => {
    await expect(
      schema.expectViolation(INSERT, [uuidv7(), BLANK_NAME], { code: '23514', constraint: CHECK }),
    ).resolves.toMatchObject({
      code: '23514',
      constraint: CHECK,
    });
    expect(await harnessRowCount()).toBe(0);
  });

  it('on the right SQLSTATE and index of a unique violation', async () => {
    const id = uuidv7();
    await schema.client.query(INSERT, [id, 'first']);
    await schema.expectViolation(INSERT, [id, 'second'], {
      code: '23505',
      constraint: 'harness_counters_pkey',
    });
    expect(await harnessRowCount()).toBe(1);
  });

  it('on the right SQLSTATE and message raised by a statement (the trigger branch)', async () => {
    await expect(
      schema.expectViolation(RAISE_PROBE, [], { code: 'P0001', message: 'schema support probe' }),
    ).resolves.toMatchObject({ code: 'P0001', constraint: null, message: 'schema support probe' });
  });

  it('and leaves the connection usable, with a valid write accepted', async () => {
    await schema.expectViolation(INSERT, [uuidv7(), BLANK_NAME], {
      code: '23514',
      constraint: CHECK,
    });
    await schema.client.query(INSERT, [uuidv7(), 'ok']);
    expect(await harnessRowCount()).toBe(1);
  });
});

describe('expectViolation: fails', () => {
  it('on a wrong SQLSTATE', async () => {
    await expect(
      schema.expectViolation(INSERT, [uuidv7(), BLANK_NAME], { code: '23505', constraint: CHECK }),
    ).rejects.toThrow(
      `expectViolation: expected SQLSTATE 23505 but PostgreSQL raised SQLSTATE 23514, constraint "${CHECK}"`,
    );
  });

  it('on a wrong constraint name', async () => {
    await expect(
      schema.expectViolation(INSERT, [uuidv7(), BLANK_NAME], {
        code: '23514',
        constraint: 'harness_counters_name_other',
      }),
    ).rejects.toThrow(
      `expectViolation: expected constraint "harness_counters_name_other" but PostgreSQL named SQLSTATE 23514, constraint "${CHECK}"`,
    );
  });

  it('on a statement that succeeds', async () => {
    await expect(
      schema.expectViolation(INSERT, [uuidv7(), 'ok'], { code: '23514', constraint: CHECK }),
    ).rejects.toThrow(
      `expectViolation: statement succeeded, expected SQLSTATE 23514 with constraint "${CHECK}"`,
    );
    expect(await harnessRowCount()).toBe(1);
  });

  it('on a wrong message', async () => {
    await expect(
      schema.expectViolation(RAISE_PROBE, [], { code: 'P0001', message: 'other' }),
    ).rejects.toThrow(
      'expectViolation: expected message "other" but PostgreSQL raised SQLSTATE P0001, constraint null, message "schema support probe"',
    );
  });

  it('on a right message with a wrong SQLSTATE', async () => {
    await expect(
      schema.expectViolation(RAISE_PROBE, [], { code: '23514', message: 'schema support probe' }),
    ).rejects.toThrow('expected SQLSTATE 23514 but PostgreSQL raised SQLSTATE P0001');
  });

  it('without a constraint or a message, or with both', async () => {
    const neither = { code: '23514' } as never;
    const both = { code: '23514', constraint: CHECK, message: 'x' } as never;
    await expect(schema.expectViolation(INSERT, [uuidv7(), BLANK_NAME], neither)).rejects.toThrow(
      'give exactly one of `constraint` or `message`',
    );
    await expect(schema.expectViolation(INSERT, [uuidv7(), BLANK_NAME], both)).rejects.toThrow(
      'give exactly one of `constraint` or `message`',
    );
  });

  it('on an error that is not a PostgreSQL violation, by rethrowing it', async () => {
    const extra = await openSchemaSession(db);
    await extra.close();
    await expect(
      extra.expectViolation(INSERT, [uuidv7(), BLANK_NAME], { code: '23514', constraint: CHECK }),
    ).rejects.not.toThrow('expectViolation:');
  });
});

describe('catalog readers on harness_counters', () => {
  it('columns: the four columns in order, with type, nullability and default', async () => {
    expect(await schema.columns('harness_counters')).toEqual([
      { name: 'id', type: 'uuid', nullable: false, default: null, maxLength: null },
      { name: 'name', type: 'text', nullable: false, default: null, maxLength: null },
      { name: 'value', type: 'integer', nullable: false, default: '0', maxLength: null },
      {
        name: 'created_at',
        type: 'timestamp with time zone',
        nullable: false,
        default: 'CURRENT_TIMESTAMP',
        maxLength: null,
      },
    ]);
  });

  it('constraints: the nonblank check and the primary key, and no NOT NULL rows', async () => {
    expect(await schema.constraints('harness_counters')).toEqual([
      {
        name: CHECK,
        contype: 'c',
        columns: ['name'],
        definition: "CHECK ((btrim(name) <> ''::text))",
        deferrable: false,
        deferred: false,
        deleteAction: null,
        referencesTable: null,
      },
      {
        name: 'harness_counters_pkey',
        contype: 'p',
        columns: ['id'],
        definition: 'PRIMARY KEY (id)',
        deferrable: false,
        deferred: false,
        deleteAction: null,
        referencesTable: null,
      },
    ]);
  });

  it('indexes: only the primary key index', async () => {
    expect(await schema.indexes('harness_counters')).toEqual([
      {
        name: 'harness_counters_pkey',
        unique: true,
        primary: true,
        method: 'btree',
        keys: ['id'],
        hasExpressions: false,
        predicate: null,
        definition:
          'CREATE UNIQUE INDEX harness_counters_pkey ON public.harness_counters USING btree (id)',
      },
    ]);
  });

  it('triggers: none', async () => {
    expect(await schema.triggers('harness_counters')).toEqual([]);
  });

  it('every table reader throws for a table that does not exist', async () => {
    const readers = [
      (table: string) => schema.columns(table),
      (table: string) => schema.constraints(table),
      (table: string) => schema.indexes(table),
      (table: string) => schema.triggers(table),
    ];
    for (const read of readers) {
      await expect(read('no_such_table')).rejects.toThrow(
        'Table "no_such_table" does not exist in schema public',
      );
    }
  });
});

describe('enumValues', () => {
  it('returns the labels in declaration order, not alphabetical order', async () => {
    // The session's temporary schema exists only after the first temporary object is created.
    await schema.client.query("CREATE TYPE pg_temp.schema_support_probe AS ENUM ('z', 'a', 'm')");
    try {
      const temp = await schema.client.query<{ nspname: string }>(
        'SELECT nspname FROM pg_namespace WHERE oid = pg_my_temp_schema()',
      );
      const tempSchema = temp.rows[0]?.nspname ?? '';
      expect(tempSchema).toMatch(/^pg_temp_\d+$/);
      expect(await schema.enumValues('schema_support_probe', tempSchema)).toEqual(['z', 'a', 'm']);
    } finally {
      await schema.client.query('DROP TYPE pg_temp.schema_support_probe');
    }
  });

  it('throws for a type that does not exist and for a type that is not an enum', async () => {
    await expect(schema.enumValues('no_such_type')).rejects.toThrow(
      'Enum "public"."no_such_type" does not exist',
    );
    await expect(schema.enumValues('harness_counters')).rejects.toThrow(
      'Enum "public"."harness_counters" does not exist',
    );
  });
});
