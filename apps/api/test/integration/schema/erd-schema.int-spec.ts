// B1.12 the migrated schema matches the ERD.
//
// `erd-manifest.ts` is written from the ERD (§1.1, §2 to §5), never from the database. This spec
// reads the PostgreSQL catalog of the migrated test database and compares it with the manifest in
// both directions: an object in the manifest that the database lacks is reported as "missing in
// database", an object in the database that the manifest lacks as "extra in database", and an
// attribute that differs (type, nullability, default, key columns, predicate, delete action,
// deferrability, trigger event, ...) as "different". Every report names the object.
//
// The only tables allowed beyond the ERD are the ones the manifest lists in `allowedExtraTables`
// (the test harness table kept by decision, and Prisma's migration history). Constraint behavior
// (reject and accept) is proven by the domain specs of B1.2 to B1.10; this spec proves that every
// object of the ERD exists, once, with the shape the ERD gives it, and that nothing else does.
//
// No row is inserted. Query plans belong to the Backend Gate.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  openSchemaSession,
  type ColumnInfo,
  type ConstraintInfo,
  type IndexInfo,
  type SchemaSession,
  type TriggerInfo,
} from '../../support/schema';
import { connectTestDatabase, type TestDatabase } from '../database';
import { ERD_MANIFEST, type ErdManifest } from './erd-manifest';

jest.setTimeout(60_000);

interface TableCatalog {
  columns: ColumnInfo[];
  constraints: ConstraintInfo[];
  indexes: IndexInfo[];
  triggers: TriggerInfo[];
}

interface Catalog {
  tables: Map<string, TableCatalog>;
  /** Index name to the position (1-based) of each key stored `DESC`. */
  descKeys: Map<string, number[]>;
  enums: Map<string, string[]>;
  functions: Map<string, string>;
  extensions: string[];
  /** Objects no ERD entry allows: views, sequences, other schemas, domains and ranges. */
  stray: string[];
}

/** One compared object: `key` is unique within its kind, `label` is the name a report shows. */
interface Entry<T> {
  key: string;
  label: string;
  where: string;
  erd?: string;
  value: T;
}

function entries<T>(list: Entry<T>[]): Map<string, Entry<T>> {
  return new Map(list.map((entry) => [entry.key, entry]));
}

function quoted(value: unknown): string {
  return JSON.stringify(value);
}

/** Records a difference between what the database has and what the manifest says. */
function attribute(out: string[], what: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    out.push(`${what} is ${quoted(actual)} in the database, ${quoted(expected)} in the manifest`);
  }
}

/** Two-way comparison of one kind of object; the result is sorted and empty when they agree. */
function diffKind<E, A>(
  kind: string,
  expected: Map<string, Entry<E>>,
  actual: Map<string, Entry<A>>,
  compare: (expected: E, actual: A) => string[],
): string[] {
  const out: string[] = [];
  for (const [key, want] of expected) {
    const have = actual.get(key);
    const at = `${want.where}${want.erd === undefined ? '' : `, ${want.erd}`}`;
    if (have === undefined) {
      out.push(`missing in database: ${kind} "${want.label}" (${at})`);
      continue;
    }
    for (const difference of compare(want.value, have.value)) {
      out.push(`different: ${kind} "${want.label}" (${at}): ${difference}`);
    }
  }
  for (const [key, have] of actual) {
    if (!expected.has(key)) out.push(`extra in database: ${kind} "${have.label}" (${have.where})`);
  }
  return out.sort();
}

/**
 * Makes a predicate or an expression comparable: drops casts (`::membership_status`), turns
 * `= ANY (ARRAY[..])` into `IN (..)`, and removes parentheses and spaces, so the ERD's wording and
 * the text PostgreSQL prints agree when they mean the same.
 */
function normalize(text: string): string {
  return text
    .replace(/::[a-z_]+(\[\])?/gi, '')
    .replace(/(\w+) = ANY \(ARRAY\[(.*?)\]\)/g, '$1 IN ($2)')
    .replace(/[()\s]/g, '');
}

/** A column default as the manifest writes it: casts and quotes off, `CURRENT_TIMESTAMP` is `now()`. */
function normalizeDefault(value: string | null): string | null {
  if (value === null) return null;
  const bare = value.replace(/::[a-z_ ]+(\[\])?/gi, '').trim();
  if (bare === 'CURRENT_TIMESTAMP') return 'now()';
  return bare.replace(/^'(.*)'$/, '$1');
}

async function readCatalog(schema: SchemaSession, manifest: ErdManifest): Promise<Catalog> {
  const query = async <R extends object>(sql: string): Promise<R[]> =>
    (await schema.client.query<R>(sql)).rows;

  const allowed = new Set(manifest.allowedExtraTables.map((table) => table.name));
  const names = await query<{ name: string }>(
    `SELECT c.relname::text AS name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY 1`,
  );
  const tables = new Map<string, TableCatalog>();
  for (const { name } of names) {
    if (allowed.has(name)) continue;
    tables.set(name, {
      columns: await schema.columns(name),
      constraints: await schema.constraints(name),
      indexes: await schema.indexes(name),
      triggers: await schema.triggers(name),
    });
  }

  const options = await query<{ name: string; options: string }>(
    `SELECT ic.relname::text AS name, i.indoption::text AS options
       FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = ic.relnamespace WHERE n.nspname = 'public'`,
  );
  const descKeys = new Map<string, number[]>();
  for (const row of options) {
    // `indoption` is one flag word per key column; bit 0 is DESC.
    const flags = row.options.split(' ').map(Number);
    descKeys.set(
      row.name,
      flags.flatMap((flag, position) => (flag % 2 === 1 ? [position + 1] : [])),
    );
  }

  const enumNames = await query<{ name: string }>(
    `SELECT t.typname::text AS name FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = 'public' AND t.typtype = 'e' ORDER BY 1`,
  );
  const enums = new Map<string, string[]>();
  for (const { name } of enumNames) enums.set(name, await schema.enumValues(name));

  const functionRows = await query<{ name: string; returns: string }>(
    `SELECT p.proname::text AS name, p.prorettype::regtype::text AS returns
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND NOT EXISTS (SELECT 1 FROM pg_depend d
                         WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')`,
  );
  const extensionRows = await query<{ name: string }>(
    'SELECT extname::text AS name FROM pg_extension ORDER BY 1',
  );

  const stray: string[] = [];
  const relations = await query<{ name: string; kind: string }>(
    `SELECT c.relname::text AS name, c.relkind::text AS kind
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('v', 'm', 'S', 'f', 'c') ORDER BY 1`,
  );
  for (const row of relations) {
    stray.push(
      `extra in database: relation "${row.name}" (kind ${row.kind}, not a table or index)`,
    );
  }
  const schemas = await query<{ name: string }>(
    `SELECT nspname::text AS name FROM pg_namespace
      WHERE nspname NOT LIKE 'pg\\_%' AND nspname NOT IN ('information_schema', 'public') ORDER BY 1`,
  );
  for (const row of schemas) stray.push(`extra in database: schema "${row.name}"`);
  const types = await query<{ name: string; kind: string }>(
    `SELECT t.typname::text AS name, t.typtype::text AS kind
       FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = 'public' AND t.typtype IN ('d', 'r', 'm') ORDER BY 1`,
  );
  for (const row of types) {
    stray.push(`extra in database: type "${row.name}" (kind ${row.kind}, not an enum)`);
  }

  return {
    tables,
    descKeys,
    enums,
    functions: new Map(functionRows.map((row) => [row.name, row.returns])),
    extensions: extensionRows.map((row) => row.name),
    stray,
  };
}

// ---------------------------------------------------------------------------------------------
// Comparisons, one per kind of object
// ---------------------------------------------------------------------------------------------

function diffTables(catalog: Catalog, manifest: ErdManifest): string[] {
  const expected = entries(
    manifest.tables.map((table) => ({
      key: table.name,
      label: table.name,
      where: 'table',
      erd: table.erd,
      value: table,
    })),
  );
  const actual = entries(
    [...catalog.tables.keys()].map((name) => ({
      key: name,
      label: name,
      where: 'table',
      value: name,
    })),
  );
  return diffKind('table', expected, actual, () => []);
}

function diffColumns(catalog: Catalog, manifest: ErdManifest): string[] {
  const expected = entries(
    manifest.tables.flatMap((table) =>
      table.columns.map((column) => ({
        key: `${table.name}.${column.name}`,
        label: `${table.name}.${column.name}`,
        where: 'column',
        erd: table.erd,
        value: column,
      })),
    ),
  );
  const actual = entries(
    [...catalog.tables].flatMap(([tableName, table]) =>
      table.columns.map((column) => ({
        key: `${tableName}.${column.name}`,
        label: `${tableName}.${column.name}`,
        where: 'column',
        value: column,
      })),
    ),
  );
  // A column of a table the manifest lacks is already reported as an extra table.
  const known = new Set(manifest.tables.map((table) => table.name));
  const onKnownTables = new Map([...actual].filter(([key]) => known.has(key.split('.')[0] ?? '')));
  return diffKind('column', expected, onKnownTables, (want, have) => {
    const out: string[] = [];
    attribute(out, 'type', have.type, want.type);
    attribute(out, 'nullable', have.nullable, want.nullable);
    attribute(out, 'default', normalizeDefault(have.default), want.default);
    return out;
  });
}

function diffPrimaryKeys(catalog: Catalog, manifest: ErdManifest): string[] {
  const expected = entries(
    manifest.tables.map((table) => ({
      key: table.name,
      label: `${table.name}_pkey`,
      where: table.name,
      erd: table.erd,
      value: table.primaryKey,
    })),
  );
  const actual = entries(
    [...catalog.tables].flatMap(([tableName, table]) =>
      table.constraints
        .filter((constraint) => constraint.contype === 'p')
        .map((constraint) => ({
          key: tableName,
          label: constraint.name,
          where: tableName,
          value: constraint.columns,
        })),
    ),
  );
  const known = new Set(manifest.tables.map((table) => table.name));
  const onKnownTables = new Map([...actual].filter(([key]) => known.has(key)));
  const out = diffKind('primary key', expected, onKnownTables, (want, have) => {
    const differences: string[] = [];
    attribute(differences, 'columns', have, want);
    return differences;
  });
  // The name is checked too: the manifest key is the table, the label is the constraint name.
  for (const [key, want] of expected) {
    const have = onKnownTables.get(key);
    if (have !== undefined && have.label !== want.label) {
      out.push(
        `different: primary key "${want.label}" (${want.where}): name is ${quoted(have.label)} in the database, ${quoted(want.label)} in the manifest`,
      );
    }
  }
  return out.sort();
}

interface UniqueFacts {
  table: string;
  keys: string[];
  where: string | null;
  deferrable: boolean;
  deferred: boolean;
}

function diffUniques(catalog: Catalog, manifest: ErdManifest): string[] {
  const expected = entries(
    manifest.uniques.map((unique) => ({
      key: unique.name,
      label: unique.name,
      where: unique.table,
      erd: unique.erd,
      value: {
        table: unique.table,
        keys: unique.keys.map(normalize),
        where: unique.where === undefined ? null : normalize(unique.where),
        deferrable: unique.deferrable,
        deferred: unique.deferrable,
      } satisfies UniqueFacts,
    })),
  );
  const actual = entries(
    [...catalog.tables].flatMap(([tableName, table]) =>
      table.indexes
        .filter((index) => index.unique && !index.primary)
        .map((index) => {
          const owner = table.constraints.find(
            (constraint) => constraint.contype === 'u' && constraint.name === index.name,
          );
          return {
            key: index.name,
            label: index.name,
            where: tableName,
            value: {
              table: tableName,
              keys: index.keys.map(normalize),
              where: index.predicate === null ? null : normalize(index.predicate),
              deferrable: owner?.deferrable ?? false,
              deferred: owner?.deferred ?? false,
            } satisfies UniqueFacts,
          };
        }),
    ),
  );
  const out = diffKind('unique', expected, actual, (want, have) => {
    const differences: string[] = [];
    attribute(differences, 'table', have.table, want.table);
    attribute(differences, 'key columns', have.keys, want.keys);
    attribute(differences, 'predicate', have.where, want.where);
    attribute(differences, 'deferrable', have.deferrable, want.deferrable);
    attribute(differences, 'initially deferred', have.deferred, want.deferred);
    return differences;
  });
  return out;
}

function diffIndexes(catalog: Catalog, manifest: ErdManifest): string[] {
  interface IndexFacts {
    table: string;
    keys: string[];
    desc: string[];
    where: string | null;
    method: string;
  }
  const expected = entries(
    manifest.indexes.map((index) => ({
      key: index.name,
      label: index.name,
      where: index.table,
      erd: index.erd,
      value: {
        table: index.table,
        keys: index.keys.map(normalize),
        desc: index.desc.map(normalize),
        where: index.where === undefined ? null : normalize(index.where),
        method: 'btree',
      } satisfies IndexFacts,
    })),
  );
  const actual = entries(
    [...catalog.tables].flatMap(([tableName, table]) =>
      table.indexes
        .filter((index) => !index.unique && !index.primary)
        .map((index) => ({
          key: index.name,
          label: index.name,
          where: tableName,
          value: {
            table: tableName,
            keys: index.keys.map(normalize),
            desc: (catalog.descKeys.get(index.name) ?? []).map((position) =>
              normalize(index.keys[position - 1] ?? ''),
            ),
            where: index.predicate === null ? null : normalize(index.predicate),
            method: index.method,
          } satisfies IndexFacts,
        })),
    ),
  );
  return diffKind('index', expected, actual, (want, have) => {
    const out: string[] = [];
    attribute(out, 'table', have.table, want.table);
    attribute(out, 'key columns', have.keys, want.keys);
    attribute(out, 'descending keys', have.desc, want.desc);
    attribute(out, 'predicate', have.where, want.where);
    attribute(out, 'access method', have.method, want.method);
    return out;
  });
}

function referencedTable(definition: string): { table: string; columns: string[] } | null {
  const match = /REFERENCES\s+(?:public\.)?"?(\w+)"?\s*\(([^)]*)\)/.exec(definition);
  if (match === null) return null;
  return {
    table: match[1] ?? '',
    columns: (match[2] ?? '').split(',').map((column) => column.trim().replaceAll('"', '')),
  };
}

function diffForeignKeys(catalog: Catalog, manifest: ErdManifest): string[] {
  interface ForeignKeyFacts {
    table: string;
    columns: string[];
    references: string | null;
    referencedColumns: string[];
    onDelete: string | null;
    deferrable: boolean;
    deferred: boolean;
  }
  const expected = entries(
    manifest.foreignKeys.map((foreignKey) => ({
      key: foreignKey.name,
      label: foreignKey.name,
      where: foreignKey.table,
      erd: foreignKey.erd,
      value: {
        table: foreignKey.table,
        columns: foreignKey.columns,
        references: foreignKey.references,
        referencedColumns: foreignKey.referencedColumns,
        onDelete: foreignKey.onDelete,
        deferrable: foreignKey.deferrable,
        deferred: foreignKey.deferrable,
      } satisfies ForeignKeyFacts,
    })),
  );
  const actions: Record<string, string> = { c: 'CASCADE', r: 'RESTRICT', a: 'NO ACTION' };
  const actual = entries(
    [...catalog.tables].flatMap(([tableName, table]) =>
      table.constraints
        .filter((constraint) => constraint.contype === 'f')
        .map((constraint) => {
          const target = referencedTable(constraint.definition);
          return {
            key: constraint.name,
            label: constraint.name,
            where: tableName,
            value: {
              table: tableName,
              columns: constraint.columns,
              references: constraint.referencesTable ?? target?.table ?? null,
              referencedColumns: target?.columns ?? [],
              onDelete:
                constraint.deleteAction === null
                  ? null
                  : (actions[constraint.deleteAction] ?? constraint.deleteAction),
              deferrable: constraint.deferrable,
              deferred: constraint.deferred,
            } satisfies ForeignKeyFacts,
          };
        }),
    ),
  );
  return diffKind('foreign key', expected, actual, (want, have) => {
    const out: string[] = [];
    attribute(out, 'table', have.table, want.table);
    attribute(out, 'columns', have.columns, want.columns);
    attribute(out, 'referenced table', have.references, want.references);
    attribute(out, 'referenced columns', have.referencedColumns, want.referencedColumns);
    attribute(out, 'delete action', have.onDelete, want.onDelete);
    attribute(out, 'deferrable', have.deferrable, want.deferrable);
    attribute(out, 'initially deferred', have.deferred, want.deferred);
    return out;
  });
}

function diffChecks(catalog: Catalog, manifest: ErdManifest): string[] {
  interface CheckFacts {
    table: string;
    columns: string[];
    definition: string;
  }
  const expected = entries(
    manifest.checks.map((check) => ({
      key: check.name,
      label: check.name,
      where: check.table,
      erd: check.erd,
      value: {
        table: check.table,
        columns: [...check.columns].sort(),
        definition: '',
      } satisfies CheckFacts,
    })),
  );
  const actual = entries(
    [...catalog.tables].flatMap(([tableName, table]) =>
      table.constraints
        .filter((constraint) => constraint.contype === 'c')
        .map((constraint) => ({
          key: constraint.name,
          label: constraint.name,
          where: tableName,
          value: {
            table: tableName,
            columns: [...constraint.columns].sort(),
            definition: constraint.definition,
          } satisfies CheckFacts,
        })),
    ),
  );
  const fragments = new Map(manifest.checks.map((check) => [check.name, check.fragments]));
  const out = diffKind('check', expected, actual, (want, have) => {
    const differences: string[] = [];
    attribute(differences, 'table', have.table, want.table);
    attribute(differences, 'columns', have.columns, want.columns);
    return differences;
  });
  for (const [name, wanted] of fragments) {
    const have = actual.get(name);
    if (have === undefined) continue;
    for (const fragment of wanted) {
      if (!have.value.definition.includes(fragment)) {
        out.push(
          `different: check "${name}" (${have.where}): the definition does not contain ${quoted(fragment)} (ERD rule)`,
        );
      }
    }
  }
  return out.sort();
}

function diffTriggers(catalog: Catalog, manifest: ErdManifest): string[] {
  interface TriggerFacts {
    table: string;
    timing: string;
    event: string;
    level: string;
    function: string;
    enabled: string;
  }
  const expected = entries(
    manifest.triggers.map((trigger) => ({
      key: trigger.name,
      label: trigger.name,
      where: trigger.table,
      erd: trigger.erd,
      value: {
        table: trigger.table,
        timing: trigger.timing,
        event: trigger.event,
        level: 'ROW',
        function: trigger.function,
        enabled: 'O',
      } satisfies TriggerFacts,
    })),
  );
  const actual = entries(
    [...catalog.tables].flatMap(([tableName, table]) =>
      table.triggers.map((trigger) => {
        const parsed =
          /^CREATE (?:CONSTRAINT )?TRIGGER \S+ (BEFORE|AFTER|INSTEAD OF) (.+?) ON \S+ (?:.*?)FOR EACH (ROW|STATEMENT)/.exec(
            trigger.definition,
          );
        return {
          key: trigger.name,
          label: trigger.name,
          where: tableName,
          value: {
            table: tableName,
            timing: parsed?.[1] ?? trigger.definition,
            event: parsed?.[2] ?? '',
            level: parsed?.[3] ?? '',
            function: trigger.function,
            enabled: trigger.enabled,
          } satisfies TriggerFacts,
        };
      }),
    ),
  );
  return diffKind('trigger', expected, actual, (want, have) => {
    const out: string[] = [];
    attribute(out, 'table', have.table, want.table);
    attribute(out, 'timing', have.timing, want.timing);
    attribute(out, 'event', have.event, want.event);
    attribute(out, 'level', have.level, want.level);
    attribute(out, 'function', have.function, want.function);
    attribute(out, 'enabled flag', have.enabled, want.enabled);
    return out;
  });
}

function diffFunctions(catalog: Catalog, manifest: ErdManifest): string[] {
  const expected = entries(
    manifest.functions.map((fn) => ({
      key: fn.name,
      label: fn.name,
      where: 'function',
      erd: fn.erd,
      value: fn.returns,
    })),
  );
  const actual = entries(
    [...catalog.functions].map(([name, returns]) => ({
      key: name,
      label: name,
      where: 'function',
      value: returns,
    })),
  );
  return diffKind('function', expected, actual, (want, have) => {
    const out: string[] = [];
    attribute(out, 'return type', have, want);
    return out;
  });
}

function diffEnums(catalog: Catalog, manifest: ErdManifest): string[] {
  const expected = entries(
    manifest.enums.map((type) => ({
      key: type.name,
      label: type.name,
      where: 'enum',
      erd: type.erd,
      value: type.values,
    })),
  );
  const actual = entries(
    [...catalog.enums].map(([name, values]) => ({
      key: name,
      label: name,
      where: 'enum',
      value: values,
    })),
  );
  return diffKind('enum', expected, actual, (want, have) => {
    const out: string[] = [];
    attribute(out, 'values in order', have, want);
    return out;
  });
}

function diffExtensions(catalog: Catalog, manifest: ErdManifest): string[] {
  const expected = entries(
    manifest.extensions.map((extension) => ({
      key: extension.name,
      label: extension.name,
      where: 'extension',
      erd: extension.erd,
      value: extension.name,
    })),
  );
  const actual = entries(
    catalog.extensions.map((name) => ({ key: name, label: name, where: 'extension', value: name })),
  );
  return diffKind('extension', expected, actual, () => []);
}

/** Constraints of a type the ERD never uses (exclusion, constraint trigger). */
function diffOtherConstraints(catalog: Catalog): string[] {
  const out: string[] = [];
  for (const [tableName, table] of catalog.tables) {
    for (const constraint of table.constraints) {
      if (!['p', 'u', 'f', 'c'].includes(constraint.contype)) {
        out.push(
          `extra in database: constraint "${constraint.name}" (${tableName}, type ${constraint.contype})`,
        );
      }
    }
  }
  return out.sort();
}

// ---------------------------------------------------------------------------------------------
// Checks on the manifest itself, and on the migrations README
// ---------------------------------------------------------------------------------------------

/**
 * ERD §5.4 intro: every cascade foreign key is led by a full index unless a primary key, a unique
 * or one of the ERD's own composite indexes already leads with it. Returns the foreign-key
 * indexes that rule asks for, so the manifest's list can be checked against it.
 */
function requiredForeignKeyIndexes(manifest: ErdManifest): string[] {
  const leading = new Set<string>();
  for (const table of manifest.tables) leading.add(`${table.name}.${table.primaryKey[0] ?? ''}`);
  for (const unique of manifest.uniques) {
    if (unique.where === undefined) leading.add(`${unique.table}.${unique.keys[0] ?? ''}`);
  }
  for (const index of manifest.indexes) {
    if (index.where === undefined && !index.serves.includes('.')) {
      leading.add(`${index.table}.${index.keys[0] ?? ''}`);
    }
  }
  return manifest.foreignKeys
    .filter((foreignKey) => foreignKey.onDelete === 'CASCADE')
    .map((foreignKey) => `${foreignKey.table}.${foreignKey.columns[0] ?? ''}`)
    .filter((key) => !leading.has(key))
    .sort();
}

function rawObjectNames(manifest: ErdManifest): string[] {
  const names = [
    ...manifest.checks.map((check) => check.name),
    ...manifest.uniques
      .filter((unique) => unique.where !== undefined || unique.deferrable)
      .map((unique) => unique.name),
    ...manifest.foreignKeys.filter((fk) => fk.deferrable).map((fk) => fk.name),
    ...manifest.indexes
      .filter((index) => index.where !== undefined || index.keys.some((key) => key.startsWith('(')))
      .map((index) => index.name),
    ...manifest.triggers.map((trigger) => trigger.name),
    ...manifest.functions.map((fn) => fn.name),
    'citext',
  ];
  return [...new Set(names)];
}

function mentions(text: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`).test(text);
}

// ---------------------------------------------------------------------------------------------

describe('the migrated schema matches the ERD', () => {
  let db: TestDatabase;
  let schema: SchemaSession;
  let catalog: Catalog;

  beforeAll(async () => {
    db = await connectTestDatabase();
    schema = await openSchemaSession(db);
    catalog = await readCatalog(schema, ERD_MANIFEST);
  });

  afterAll(async () => {
    await schema.close();
    await db.disconnect();
  });

  it('has exactly the 33 tables of ERD §2 (and only the allowed extras)', () => {
    expect(diffTables(catalog, ERD_MANIFEST)).toEqual([]);
  });

  it('has the columns of ERD §2 with their type, nullability and default, and no other', () => {
    expect(diffColumns(catalog, ERD_MANIFEST)).toEqual([]);
  });

  it('has the primary keys of ERD §2', () => {
    expect(diffPrimaryKeys(catalog, ERD_MANIFEST)).toEqual([]);
  });

  it('has the 30 enums of ERD §2.8 with their values in order', () => {
    expect(diffEnums(catalog, ERD_MANIFEST)).toEqual([]);
  });

  it('has the unique indexes and constraints of ERD §2 and §5.2, and no other', () => {
    expect(diffUniques(catalog, ERD_MANIFEST)).toEqual([]);
  });

  it('has the 84 foreign keys of ERD §3 with the delete action and deferrability of §5.1', () => {
    expect(diffForeignKeys(catalog, ERD_MANIFEST)).toEqual([]);
  });

  it('has the CHECK constraints of ERD §2 and §1.1, and no other', () => {
    expect(diffChecks(catalog, ERD_MANIFEST)).toEqual([]);
  });

  it('has the indexes of ERD §5.4 and the foreign-key indexes it asks for, and no other', () => {
    expect(diffIndexes(catalog, ERD_MANIFEST)).toEqual([]);
  });

  it('has the triggers and functions of ERD §5.2, and no other', () => {
    expect([
      ...diffTriggers(catalog, ERD_MANIFEST),
      ...diffFunctions(catalog, ERD_MANIFEST),
    ]).toEqual([]);
  });

  it('has the extensions the ERD needs, and no other', () => {
    expect(diffExtensions(catalog, ERD_MANIFEST)).toEqual([]);
  });

  it('has no view, sequence, extra schema, domain, range or constraint of an unused type', () => {
    expect([...catalog.stray.sort(), ...diffOtherConstraints(catalog)]).toEqual([]);
  });
});

describe('the manifest itself', () => {
  it('has the counts the ERD gives', () => {
    const cascade = ERD_MANIFEST.foreignKeys.filter((fk) => fk.onDelete === 'CASCADE');
    const restrict = ERD_MANIFEST.foreignKeys.filter((fk) => fk.onDelete === 'RESTRICT');
    expect({
      tables: ERD_MANIFEST.tables.length,
      enums: ERD_MANIFEST.enums.length,
      foreignKeys: ERD_MANIFEST.foreignKeys.length,
      cascade: cascade.length,
      restrict: restrict.length,
      cascadeAllDeferrable: cascade.every((fk) => fk.deferrable),
      restrictNoneDeferrable: restrict.every((fk) => !fk.deferrable),
      uniques: ERD_MANIFEST.uniques.length,
      checks: ERD_MANIFEST.checks.length,
      indexes: ERD_MANIFEST.indexes.length,
      triggers: ERD_MANIFEST.triggers.length,
      functions: ERD_MANIFEST.functions.length,
    }).toEqual({
      tables: 33,
      enums: 30,
      foreignKeys: 84,
      cascade: 35,
      restrict: 49,
      cascadeAllDeferrable: true,
      restrictNoneDeferrable: true,
      uniques: 30,
      checks: 60,
      indexes: 45,
      triggers: 3,
      functions: 2,
    });
  });

  it('numbers the foreign keys 1 to 84 once each, as ERD §3 and §3.7 do', () => {
    expect(ERD_MANIFEST.foreignKeys.map((fk) => fk.number)).toEqual(
      Array.from({ length: 84 }, (_, position) => position + 1),
    );
  });

  it('lists the foreign-key indexes the ERD §5.4 rule asks for, no more and no fewer', () => {
    const listed = ERD_MANIFEST.indexes
      .filter((index) => index.serves.includes('.'))
      .map((index) => index.serves)
      .sort();
    expect(listed).toHaveLength(24);
    expect(listed).toEqual(requiredForeignKeyIndexes(ERD_MANIFEST));
  });

  it('lists the 21 indexes of ERD §5.4 that no unique provides (Q-01, Q-02, Q-05, Q-08 to Q-18)', () => {
    const queries = ERD_MANIFEST.indexes.filter((index) => /^Q-\d+$/.test(index.serves));
    expect(queries).toHaveLength(21);
    expect([...new Set(queries.map((index) => index.serves))].sort()).toEqual(
      [
        'Q-01',
        'Q-02',
        'Q-05',
        'Q-08',
        'Q-09',
        'Q-10',
        'Q-11',
        'Q-12',
        'Q-13',
        'Q-14',
        'Q-15',
        'Q-16',
        'Q-17',
        'Q-18',
      ].sort(),
    );
  });
});

describe('the migrations README', () => {
  const migrations = join(__dirname, '../../../prisma/migrations');
  const readmePath = join(migrations, 'README.md');

  it('exists', () => {
    expect(existsSync(readmePath)).toBe(true);
  });

  it('names every raw object of the manifest in its "Current raw objects" table', () => {
    const readme = readFileSync(readmePath, 'utf8');
    const table = readme.slice(readme.indexOf('## Current raw objects'));
    const missing = rawObjectNames(ERD_MANIFEST).filter((name) => !mentions(table, name));
    expect(missing).toEqual([]);
  });

  it('names every migration folder in that table, and only folders that exist', () => {
    const readme = readFileSync(readmePath, 'utf8');
    const table = readme.slice(readme.indexOf('## Current raw objects'));
    const folders = readdirSync(migrations, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    const named = [
      ...new Set([...table.matchAll(/^\| `(\d{14}_\w+)` \|/gm)].map((m) => m[1] ?? '')),
    ];
    expect({
      notInReadme: folders.filter((folder) => !named.includes(folder)),
      notOnDisk: named.filter((name) => !folders.includes(name)),
    }).toEqual({ notInReadme: [], notOnDisk: [] });
  });
});
