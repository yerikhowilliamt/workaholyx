// B1.6 card history detail (ERD §2.3 CardFieldChange and CardAssignmentChange, §3.3 items 23-24,
// §3.7 items 70-71, §2.8 CardField, AssignmentRole and ReplacementReason, §5.1) on real PostgreSQL.
// Each rejected statement breaks exactly one constraint and is checked by SQLSTATE and constraint
// name; each is paired with a write that PostgreSQL accepts. The catalog tests prove what a write
// cannot: the two foreign keys into the card subtree are ON DELETE CASCADE, DEFERRABLE and INITIALLY
// DEFERRED, and the two foreign keys to users are RESTRICT. Comments are in comments.int-spec.ts.
import { uuidv7 } from '../../../src/common/ids/uuidv7';
import {
  insertCard,
  insertCardAssignmentChange,
  insertCardChange,
  insertCardFieldChange,
  insertUser,
} from '../../support/fixtures';
import { openSchemaSession, type SchemaSession } from '../../support/schema';
import { connectTestDatabase, type TestDatabase } from '../database';

jest.setTimeout(30_000);

const UNIQUE_VIOLATION = '23505';
const FOREIGN_KEY_VIOLATION = '23503';
const RESTRICT_VIOLATION = '23001';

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

async function scalar(sql: string, params: unknown[]): Promise<string | undefined> {
  const result = await schema.client.query<Record<string, string>>(sql, params);
  const row = result.rows[0];
  return row === undefined ? undefined : Object.values(row)[0];
}

/** Runs `body` in a transaction and returns; the body COMMITs, or the helper rolls back on a throw. */
async function inTransaction(body: () => Promise<void>): Promise<void> {
  await schema.client.query('BEGIN');
  try {
    await body();
  } catch (error: unknown) {
    await schema.client.query('ROLLBACK');
    throw error;
  }
}

const INSERT_FIELD = `INSERT INTO card_field_changes (change_id, field, before_value, after_value)
  VALUES ($1, $2, $3::jsonb, $4::jsonb)`;
const INSERT_ASSIGNMENT = `INSERT INTO card_assignment_changes
    (change_id, role, previous_user_id, new_user_id, reason)
  VALUES ($1, $2, $3, $4, $5)`;

describe('CardFieldChange primary key (changeId, field) (ERD §2.3, §3.3 item 23)', () => {
  it('has the primary key (change_id, field)', async () => {
    const key = (await schema.constraints('card_field_changes')).find((c) => c.contype === 'p');
    expect(key).toMatchObject({
      name: 'card_field_changes_pkey',
      columns: ['change_id', 'field'],
    });
  });

  it('rejects a second row for one change and field', async () => {
    const { changeId } = await insertCardFieldChange(schema.client, { field: 'TITLE' });
    await schema.expectViolation(INSERT_FIELD, [changeId, 'TITLE', '"x"', '"y"'], {
      code: UNIQUE_VIOLATION,
      constraint: 'card_field_changes_pkey',
    });
    expect(
      await scalar('SELECT count(*) FROM card_field_changes WHERE change_id = $1', [changeId]),
    ).toBe('1');
  });

  it('accepts another field on the same change, and the same field on another change', async () => {
    const { changeId } = await insertCardFieldChange(schema.client, { field: 'TITLE' });
    for (const field of ['DESCRIPTION', 'DUE_AT', 'PRIORITY']) {
      await insertCardFieldChange(schema.client, { changeId, field: field as 'TITLE' });
    }
    await insertCardFieldChange(schema.client, { field: 'TITLE' });
    expect(
      await scalar('SELECT count(*) FROM card_field_changes WHERE change_id = $1', [changeId]),
    ).toBe('4');
  });

  it('accepts SQL NULL for the before and after values, and keeps a JSON null apart from it', async () => {
    const { changeId } = await insertCard(schema.client);
    await schema.client.query(INSERT_FIELD, [changeId, 'DESCRIPTION', null, null]);
    await schema.client.query(INSERT_FIELD, [changeId, 'DUE_AT', 'null', '"2026-10-15T10:00:00Z"']);
    expect(
      await scalar(
        'SELECT (before_value IS NULL)::text FROM card_field_changes WHERE change_id = $1 AND field = $2',
        [changeId, 'DESCRIPTION'],
      ),
    ).toBe('true');
    expect(
      await scalar(
        'SELECT (before_value IS NULL)::text FROM card_field_changes WHERE change_id = $1 AND field = $2',
        [changeId, 'DUE_AT'],
      ),
    ).toBe('false');
  });

  it('rejects a field that is not one of the four CardField values', async () => {
    const { changeId } = await insertCard(schema.client);
    // An invalid enum label is SQLSTATE 22P02 with no constraint, so the message is the evidence.
    await expect(
      schema.client.query(INSERT_FIELD, [changeId, 'ASSIGNEE', '"x"', '"y"']),
    ).rejects.toThrow('invalid input value for enum card_field');
  });
});

describe('CardAssignmentChange primary key (changeId, role) (ERD §2.3, §3.3 item 24)', () => {
  it('has the primary key (change_id, role)', async () => {
    const key = (await schema.constraints('card_assignment_changes')).find(
      (c) => c.contype === 'p',
    );
    expect(key).toMatchObject({
      name: 'card_assignment_changes_pkey',
      columns: ['change_id', 'role'],
    });
  });

  it('rejects a second row for one change and role', async () => {
    const { changeId } = await insertCardAssignmentChange(schema.client, { role: 'ASSIGNEE' });
    const other = await insertUser(schema.client);
    await schema.expectViolation(
      INSERT_ASSIGNMENT,
      [changeId, 'ASSIGNEE', null, other, 'INITIAL'],
      { code: UNIQUE_VIOLATION, constraint: 'card_assignment_changes_pkey' },
    );
    expect(
      await scalar('SELECT count(*) FROM card_assignment_changes WHERE change_id = $1', [changeId]),
    ).toBe('1');
  });

  it('accepts both roles on one change, and the same role on another change', async () => {
    const { changeId } = await insertCardAssignmentChange(schema.client, { role: 'ASSIGNEE' });
    await insertCardAssignmentChange(schema.client, { changeId, role: 'REVIEWER' });
    await insertCardAssignmentChange(schema.client, { role: 'ASSIGNEE' });
    expect(
      await scalar('SELECT count(*) FROM card_assignment_changes WHERE change_id = $1', [changeId]),
    ).toBe('2');
  });

  it('accepts a replacement with a previous holder, and an initial assignment without one', async () => {
    const previous = await insertUser(schema.client);
    const { changeId } = await insertCard(schema.client);
    await schema.client.query(INSERT_ASSIGNMENT, [
      changeId,
      'ASSIGNEE',
      previous,
      await insertUser(schema.client),
      'MEMBER_LEFT',
    ]);
    await schema.client.query(INSERT_ASSIGNMENT, [
      changeId,
      'REVIEWER',
      null,
      await insertUser(schema.client),
      'INITIAL',
    ]);
    expect(
      await scalar(
        'SELECT previous_user_id FROM card_assignment_changes WHERE change_id = $1 AND role = $2',
        [changeId, 'ASSIGNEE'],
      ),
    ).toBe(previous);
  });

  it('requires a new holder and a reason (NOT NULL), and allows no previous holder', async () => {
    const columns = await schema.columns('card_assignment_changes');
    const nullable = (name: string): boolean | undefined =>
      columns.find((c) => c.name === name)?.nullable;
    expect(nullable('new_user_id')).toBe(false);
    expect(nullable('reason')).toBe(false);
    expect(nullable('previous_user_id')).toBe(true);
    expect(columns.map((c) => c.name)).toEqual(
      expect.arrayContaining(['change_id', 'role', 'previous_user_id', 'new_user_id', 'reason']),
    );
  });
});

describe('Users referenced by assignment changes cannot be deleted (ERD §5.1, §3.7 items 70-71)', () => {
  it('rejects deleting the new holder (RESTRICT)', async () => {
    const newUserId = await insertUser(schema.client);
    await insertCardAssignmentChange(schema.client, { newUserId });
    await schema.expectViolation('DELETE FROM users WHERE id = $1', [newUserId], {
      code: RESTRICT_VIOLATION,
      constraint: 'card_assignment_changes_new_user_id_fkey',
    });
  });

  it('rejects deleting the previous holder (RESTRICT), who holds no other reference', async () => {
    const previousUserId = await insertUser(schema.client);
    await insertCardAssignmentChange(schema.client, {
      previousUserId,
      reason: 'MEMBER_REMOVED',
    });
    await schema.expectViolation('DELETE FROM users WHERE id = $1', [previousUserId], {
      code: RESTRICT_VIOLATION,
      constraint: 'card_assignment_changes_previous_user_id_fkey',
    });
  });

  it('accepts deleting a user that no assignment change references', async () => {
    const lonely = await insertUser(schema.client);
    await insertCardAssignmentChange(schema.client);
    await schema.client.query('DELETE FROM users WHERE id = $1', [lonely]);
    expect(await scalar('SELECT count(*) FROM users WHERE id = $1', [lonely])).toBe('0');
  });
});

describe('Card subtree foreign keys of the history detail (ERD §5.1, §3.3 items 23-24)', () => {
  const CASCADING = [
    ['card_field_changes', 'card_field_changes_change_id_fkey'],
    ['card_assignment_changes', 'card_assignment_changes_change_id_fkey'],
  ] as const;

  it.each(CASCADING)(
    'declares %s.%s as CASCADE, DEFERRABLE and INITIALLY DEFERRED against card_changes',
    async (table, name) => {
      const foreignKey = (await schema.constraints(table)).find((c) => c.name === name);
      expect(foreignKey).toMatchObject({
        contype: 'f',
        columns: ['change_id'],
        referencesTable: 'card_changes',
        deleteAction: 'c',
        deferrable: true,
        deferred: true,
      });
    },
  );

  it('declares the two foreign keys to users as RESTRICT and not deferrable', async () => {
    const summary = (await schema.constraints('card_assignment_changes'))
      .filter((c) => c.contype === 'f' && c.referencesTable === 'users')
      .map((c) => `${c.name} ${String(c.deleteAction)} ${String(c.deferrable)}`)
      .sort();
    expect(summary).toEqual([
      'card_assignment_changes_new_user_id_fkey r false',
      'card_assignment_changes_previous_user_id_fkey r false',
    ]);
  });

  it('rejects, at COMMIT, a field change for a change that does not exist', async () => {
    await schema.expectViolation(INSERT_FIELD, [uuidv7(), 'TITLE', '"x"', '"y"'], {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'card_field_changes_change_id_fkey',
    });
  });

  it('rejects, at COMMIT, an assignment change for a change that does not exist', async () => {
    const newUserId = await insertUser(schema.client);
    await schema.expectViolation(
      INSERT_ASSIGNMENT,
      [uuidv7(), 'ASSIGNEE', null, newUserId, 'INITIAL'],
      { code: FOREIGN_KEY_VIOLATION, constraint: 'card_assignment_changes_change_id_fkey' },
    );
  });

  it('accepts the field and assignment rows before the change they belong to, in one transaction', async () => {
    const { cardId } = await insertCard(schema.client);
    const newUserId = await insertUser(schema.client);
    const actorUserId = await insertUser(schema.client);
    const changeId = uuidv7();
    await inTransaction(async () => {
      // Both children point at a change that is inserted afterwards; the check is at COMMIT.
      await schema.client.query(INSERT_FIELD, [changeId, 'TITLE', '"a"', '"b"']);
      await schema.client.query(INSERT_ASSIGNMENT, [
        changeId,
        'REVIEWER',
        null,
        newUserId,
        'INITIAL',
      ]);
      await insertCardChange(schema.client, {
        id: changeId,
        cardId,
        changeType: 'METADATA_EDITED',
        actorUserId,
      });
      await schema.client.query('COMMIT');
    });
    expect(
      await scalar('SELECT count(*) FROM card_field_changes WHERE change_id = $1', [changeId]),
    ).toBe('1');
    expect(
      await scalar('SELECT count(*) FROM card_assignment_changes WHERE change_id = $1', [changeId]),
    ).toBe('1');
  });

  it('rejects, at COMMIT, a transaction whose change is never inserted, and rolls it back', async () => {
    const changeId = uuidv7();
    await inTransaction(async () => {
      await schema.client.query(INSERT_FIELD, [changeId, 'TITLE', '"a"', '"b"']);
      await schema.expectViolation('COMMIT', [], {
        code: FOREIGN_KEY_VIOLATION,
        constraint: 'card_field_changes_change_id_fkey',
      });
    });
    expect(
      await scalar('SELECT count(*) FROM card_field_changes WHERE change_id = $1', [changeId]),
    ).toBe('0');
  });

  it('deletes a card together with the field and assignment rows of its changes', async () => {
    const { cardId, changeId } = await insertCard(schema.client);
    await insertCardFieldChange(schema.client, { changeId, field: 'PRIORITY' });
    await insertCardAssignmentChange(schema.client, { changeId, role: 'ASSIGNEE' });
    await schema.client.query('DELETE FROM cards WHERE id = $1', [cardId]);
    expect(await scalar('SELECT count(*) FROM card_changes', [])).toBe('0');
    expect(await scalar('SELECT count(*) FROM card_field_changes', [])).toBe('0');
    expect(await scalar('SELECT count(*) FROM card_assignment_changes', [])).toBe('0');
  });
});

describe('Enums of the history detail (ERD §2.8)', () => {
  it('lists the values in order', async () => {
    expect(await schema.enumValues('card_field')).toEqual([
      'TITLE',
      'DESCRIPTION',
      'DUE_AT',
      'PRIORITY',
    ]);
    expect(await schema.enumValues('assignment_role')).toEqual(['ASSIGNEE', 'REVIEWER']);
    expect(await schema.enumValues('replacement_reason')).toEqual([
      'INITIAL',
      'MEMBER_LEFT',
      'MEMBER_REMOVED',
      'MEMBER_DEACTIVATED',
      'REVIEWER_ELIGIBILITY_REVOKED',
    ]);
  });

  it('accepts every ReplacementReason and rejects one that is not a value (vacation is not one)', async () => {
    for (const reason of await schema.enumValues('replacement_reason')) {
      await insertCardAssignmentChange(schema.client, { reason: reason as 'INITIAL' });
    }
    expect(await scalar('SELECT count(*) FROM card_assignment_changes', [])).toBe('5');
    await expect(
      schema.client.query(INSERT_ASSIGNMENT, [
        (await insertCard(schema.client)).changeId,
        'ASSIGNEE',
        null,
        await insertUser(schema.client),
        'VACATION',
      ]),
    ).rejects.toThrow('invalid input value for enum replacement_reason');
  });
});
