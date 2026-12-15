// B1.7 uploads and attachments (ERD §2.4 UploadAttempt and Attachment, §3.4 items 31-35, §2.8
// UploadAttemptStatus and AttachmentState, §5.1) on real PostgreSQL. Each rejected statement breaks
// exactly one constraint and is checked by SQLSTATE and constraint name, because PostgreSQL does not
// say which of two it reports; each is paired with a write it accepts. The catalog tests prove what a
// write cannot: every foreign key into the card subtree is ON DELETE CASCADE, DEFERRABLE and INITIALLY
// DEFERRED, and the one to users is RESTRICT. The five-active-files rule is an application rule
// (ERD §5.3, B7), so nothing here checks it.
import { uuidv7 } from '../../../src/common/ids/uuidv7';
import {
  insertAttachment,
  insertCard,
  insertCardChange,
  insertUploadAttempt,
  insertUser,
} from '../../support/fixtures';
import { openSchemaSession, type SchemaSession } from '../../support/schema';
import { connectTestDatabase, type TestDatabase } from '../database';

jest.setTimeout(30_000);

const UNIQUE_VIOLATION = '23505';
const CHECK_VIOLATION = '23514';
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

// The nine types the project owner decided on 2026-10-08, written out here and not derived from the migration.
const ALLOWED_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/csv',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'image/jpeg',
  'image/png',
  'image/webp',
];

const INSERT_ATTACHMENT = `INSERT INTO attachments (id, card_id, upload_attempt_id, original_filename,
    content_type, size_bytes, object_key, state, added_change_id, removed_change_id)
  VALUES ($1, $2, $3, 'notes.txt', $4, $5, $6, $7, $8, $9)`;
const INSERT_ATTEMPT = `INSERT INTO upload_attempts (id, card_id, actor_user_id, temp_object_key,
    declared_filename, status, expires_at)
  VALUES ($1, $2, $3, $4, 'notes.txt', 'ISSUED', now() + interval '15 minutes')`;

interface Prepared {
  cardId: string;
  uploadAttemptId: string;
  addedChangeId: string;
  removedChangeId: string;
}

/**
 * A card with an upload attempt, and an `ATTACHMENT_ADDED` and an `ATTACHMENT_REMOVED` change for
 * the attachments a test inserts. An attachment change names a file (ERD §2.3), so the two
 * changes belong to one host file on another card: it adds one attachment, one upload attempt and
 * three changes (its card's CREATED change, the addition and the removal) to the database,
 * and nothing to `cardId`.
 */
async function prepare(): Promise<Prepared> {
  const { cardId } = await insertCard(schema.client);
  const { uploadAttemptId } = await insertUploadAttempt(schema.client, {
    cardId,
    status: 'FINALIZED',
  });
  const host = await insertAttachment(schema.client, { state: 'REMOVED', withRemoval: true });
  return {
    cardId,
    uploadAttemptId,
    addedChangeId: host.addedChangeId,
    removedChangeId: host.removedChangeId ?? '',
  };
}

/** The rows `prepare` leaves in the database besides the card's own. */
const HOST = { attachments: '1', uploadAttempts: '1', changes: '3' };

interface Row {
  id?: string;
  contentType?: string;
  sizeBytes?: number;
  objectKey?: string;
  state?: string;
  /** `undefined` and `null` are both no removal change. */
  removedChangeId?: string | null;
  uploadAttemptId?: string;
  addedChangeId?: string;
}

function statement(p: Prepared, row: Row = {}): [sql: string, params: unknown[]] {
  const id = row.id ?? uuidv7();
  return [
    INSERT_ATTACHMENT,
    [
      id,
      p.cardId,
      row.uploadAttemptId ?? p.uploadAttemptId,
      row.contentType ?? 'text/plain',
      row.sizeBytes ?? 1024,
      row.objectKey ?? `attachments/cards/${p.cardId}/${id}`,
      row.state ?? 'ACTIVE',
      row.addedChangeId ?? p.addedChangeId,
      row.removedChangeId ?? null,
    ],
  ];
}

async function accepts(sql: string, params: unknown[]): Promise<void> {
  await schema.client.query(sql, params);
}

describe('Attachment.contentType allowlist (ERD §2.4, FR-22)', () => {
  it.each(ALLOWED_TYPES)('accepts %s', async (contentType) => {
    const p = await prepare();
    await accepts(...statement(p, { contentType }));
    expect(
      await scalar('SELECT content_type FROM attachments WHERE card_id = $1', [p.cardId]),
    ).toBe(contentType);
  });

  it.each(['image/gif', 'IMAGE/PNG', 'text/plain; charset=utf-8', '', 'Text/Plain', ' text/plain'])(
    'rejects %j',
    async (contentType) => {
      const p = await prepare();
      await schema.expectViolation(...statement(p, { contentType }), {
        code: CHECK_VIOLATION,
        constraint: 'attachments_content_type_allowed',
      });
      expect(await scalar('SELECT count(*) FROM attachments', [])).toBe(HOST.attachments);
    },
  );

  it('allows exactly nine types in the check', async () => {
    const check = (await schema.constraints('attachments')).find(
      (c) => c.name === 'attachments_content_type_allowed',
    );
    expect(check?.contype).toBe('c');
    const listed = check?.definition.match(/'[^']+'/g) ?? [];
    expect(listed.map((literal) => literal.slice(1, -1)).sort()).toEqual([...ALLOWED_TYPES].sort());
  });
});

describe('Attachment.sizeBytes range (ERD §2.4, D-16)', () => {
  it.each([0, 10_000_001, -1])('rejects %i bytes', async (sizeBytes) => {
    const p = await prepare();
    await schema.expectViolation(...statement(p, { sizeBytes }), {
      code: CHECK_VIOLATION,
      constraint: 'attachments_size_bytes_range',
    });
    expect(await scalar('SELECT count(*) FROM attachments', [])).toBe(HOST.attachments);
  });

  it.each([1, 10_000_000])('accepts %i bytes', async (sizeBytes) => {
    const p = await prepare();
    await accepts(...statement(p, { sizeBytes }));
    expect(await scalar('SELECT size_bytes FROM attachments WHERE card_id = $1', [p.cardId])).toBe(
      String(sizeBytes),
    );
  });
});

describe('Attachment.removedChangeId set iff state <> ACTIVE (ERD §2.4)', () => {
  it.each(['REMOVED', 'PURGED'])('rejects %s without a removal change', async (state) => {
    const p = await prepare();
    await schema.expectViolation(...statement(p, { state }), {
      code: CHECK_VIOLATION,
      constraint: 'attachments_removed_change_id_iff_not_active',
    });
  });

  it('rejects ACTIVE with a removal change', async () => {
    const p = await prepare();
    await schema.expectViolation(...statement(p, { removedChangeId: p.removedChangeId }), {
      code: CHECK_VIOLATION,
      constraint: 'attachments_removed_change_id_iff_not_active',
    });
  });

  it.each(['REMOVED', 'PURGED'])('accepts %s with a removal change', async (state) => {
    const p = await prepare();
    await accepts(...statement(p, { state, removedChangeId: p.removedChangeId }));
    expect(await scalar('SELECT state::text FROM attachments WHERE card_id = $1', [p.cardId])).toBe(
      state,
    );
  });

  it('accepts ACTIVE without a removal change', async () => {
    const p = await prepare();
    await accepts(...statement(p));
    expect(
      await scalar('SELECT (removed_change_id IS NULL)::text FROM attachments WHERE card_id = $1', [
        p.cardId,
      ]),
    ).toBe('true');
  });

  it('clears the removal change when the file is restored, and rejects clearing it alone', async () => {
    const p = await prepare();
    const id = uuidv7();
    await accepts(...statement(p, { id, state: 'REMOVED', removedChangeId: p.removedChangeId }));
    await schema.expectViolation(
      'UPDATE attachments SET removed_change_id = NULL WHERE id = $1',
      [id],
      { code: CHECK_VIOLATION, constraint: 'attachments_removed_change_id_iff_not_active' },
    );
    await schema.client.query(
      "UPDATE attachments SET state = 'ACTIVE', removed_change_id = NULL WHERE id = $1",
      [id],
    );
    expect(await scalar('SELECT state::text FROM attachments WHERE id = $1', [id])).toBe('ACTIVE');
  });
});

describe('Uniques of uploads and attachments (ERD §2.4, §3.4 item 32)', () => {
  it('rejects a second attachment from one upload attempt, and accepts one from another attempt', async () => {
    const p = await prepare();
    await accepts(...statement(p));
    await schema.expectViolation(...statement(p), {
      code: UNIQUE_VIOLATION,
      constraint: 'attachments_upload_attempt_id_key',
    });
    const other = await insertUploadAttempt(schema.client, {
      cardId: p.cardId,
      status: 'FINALIZED',
    });
    await accepts(...statement(p, { uploadAttemptId: other.uploadAttemptId }));
    expect(await scalar('SELECT count(*) FROM attachments WHERE card_id = $1', [p.cardId])).toBe(
      '2',
    );
  });

  it('rejects a second attachment with the same object key, and accepts a different key', async () => {
    const p = await prepare();
    const other = await insertUploadAttempt(schema.client, {
      cardId: p.cardId,
      status: 'FINALIZED',
    });
    await accepts(...statement(p, { objectKey: 'attachments/cards/x/one' }));
    await schema.expectViolation(
      ...statement(p, {
        uploadAttemptId: other.uploadAttemptId,
        objectKey: 'attachments/cards/x/one',
      }),
      { code: UNIQUE_VIOLATION, constraint: 'attachments_object_key_key' },
    );
    await accepts(
      ...statement(p, {
        uploadAttemptId: other.uploadAttemptId,
        objectKey: 'attachments/cards/x/two',
      }),
    );
  });

  it('rejects a second upload attempt with the same temporary key, and accepts a different key', async () => {
    const { cardId } = await insertCard(schema.client);
    const userId = await insertUser(schema.client);
    await accepts(INSERT_ATTEMPT, [uuidv7(), cardId, userId, 'uploads/cards/x/one']);
    await schema.expectViolation(
      INSERT_ATTEMPT,
      [uuidv7(), cardId, userId, 'uploads/cards/x/one'],
      {
        code: UNIQUE_VIOLATION,
        constraint: 'upload_attempts_temp_object_key_key',
      },
    );
    await accepts(INSERT_ATTEMPT, [uuidv7(), cardId, userId, 'uploads/cards/x/two']);
  });

  it.each([
    ['upload_attempts', 'upload_attempts_temp_object_key_key', ['temp_object_key']],
    ['attachments', 'attachments_upload_attempt_id_key', ['upload_attempt_id']],
    ['attachments', 'attachments_object_key_key', ['object_key']],
  ])('has the unique index %s.%s on %j', async (table, name, keys) => {
    const index = (await schema.indexes(table)).find((i) => i.name === name);
    expect(index).toMatchObject({ unique: true, primary: false, keys, predicate: null });
  });

  it('allows several attempts and attachments for one card', async () => {
    const p = await prepare();
    await accepts(...statement(p));
    await insertAttachment(schema.client, { cardId: p.cardId });
    await insertAttachment(schema.client, { cardId: p.cardId });
    expect(await scalar('SELECT count(*) FROM attachments WHERE card_id = $1', [p.cardId])).toBe(
      '3',
    );
    expect(
      await scalar('SELECT count(*) FROM upload_attempts WHERE card_id = $1', [p.cardId]),
    ).toBe('3');
  });
});

describe('Card subtree foreign keys of uploads and attachments (ERD §5.1, §3.4 items 31-35)', () => {
  const CASCADING = [
    ['upload_attempts', 'upload_attempts_card_id_fkey', 'cards'],
    ['attachments', 'attachments_card_id_fkey', 'cards'],
    ['attachments', 'attachments_upload_attempt_id_fkey', 'upload_attempts'],
    ['attachments', 'attachments_added_change_id_fkey', 'card_changes'],
    ['attachments', 'attachments_removed_change_id_fkey', 'card_changes'],
  ] as const;

  it.each(CASCADING)(
    'declares %s.%s as CASCADE, DEFERRABLE and INITIALLY DEFERRED against %s',
    async (table, name, target) => {
      const foreignKey = (await schema.constraints(table)).find((c) => c.name === name);
      expect(foreignKey).toMatchObject({
        contype: 'f',
        referencesTable: target,
        deleteAction: 'c',
        deferrable: true,
        deferred: true,
      });
    },
  );

  it('declares the foreign key to users as RESTRICT and not deferrable, and no other foreign key exists', async () => {
    const foreignKeys: string[] = [];
    for (const table of ['upload_attempts', 'attachments']) {
      for (const c of await schema.constraints(table)) {
        if (c.contype === 'f') foreignKeys.push(c.name);
      }
    }
    const restrict = (await schema.constraints('upload_attempts')).find(
      (c) => c.name === 'upload_attempts_actor_user_id_fkey',
    );
    expect(restrict).toMatchObject({
      contype: 'f',
      referencesTable: 'users',
      deleteAction: 'r',
      deferrable: false,
    });
    expect(foreignKeys.sort()).toEqual(
      [...CASCADING.map(([, name]) => name), 'upload_attempts_actor_user_id_fkey'].sort(),
    );
  });

  it('rejects deleting a user who is the actor of an upload attempt (RESTRICT)', async () => {
    const actorUserId = await insertUser(schema.client);
    await insertUploadAttempt(schema.client, { actorUserId });
    await schema.expectViolation('DELETE FROM users WHERE id = $1', [actorUserId], {
      code: RESTRICT_VIOLATION,
      constraint: 'upload_attempts_actor_user_id_fkey',
    });
  });

  it('rejects rows that point at a card, attempt, user or change that does not exist', async () => {
    const p = await prepare();
    const userId = await insertUser(schema.client);
    await schema.expectViolation(
      INSERT_ATTEMPT,
      [uuidv7(), uuidv7(), userId, 'uploads/cards/x/a'],
      {
        code: FOREIGN_KEY_VIOLATION,
        constraint: 'upload_attempts_card_id_fkey',
      },
    );
    await schema.expectViolation(
      INSERT_ATTEMPT,
      [uuidv7(), p.cardId, uuidv7(), 'uploads/cards/x/b'],
      { code: FOREIGN_KEY_VIOLATION, constraint: 'upload_attempts_actor_user_id_fkey' },
    );
    const [sql, params] = statement(p);
    const withParam = (index: number, value: unknown): unknown[] =>
      params.map((param, i) => (i === index ? value : param));
    await schema.expectViolation(sql, withParam(1, uuidv7()), {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'attachments_card_id_fkey',
    });
    await schema.expectViolation(sql, withParam(2, uuidv7()), {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'attachments_upload_attempt_id_fkey',
    });
    await schema.expectViolation(sql, withParam(7, uuidv7()), {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'attachments_added_change_id_fkey',
    });
    await schema.expectViolation(...statement(p, { state: 'REMOVED', removedChangeId: uuidv7() }), {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'attachments_removed_change_id_fkey',
    });
  });

  it('accepts the attachment before its upload attempt and its change in one transaction', async () => {
    const { cardId } = await insertCard(schema.client);
    const attemptId = uuidv7();
    const changeId = uuidv7();
    const attachmentId = uuidv7();
    const p: Prepared = {
      cardId,
      uploadAttemptId: attemptId,
      addedChangeId: changeId,
      removedChangeId: changeId,
    };
    await inTransaction(async () => {
      // The attachment points at an attempt and a change that do not exist yet: each reference is
      // checked at COMMIT.
      await schema.client.query(...statement(p, { id: attachmentId }));
      await insertUploadAttempt(schema.client, { id: attemptId, cardId, status: 'FINALIZED' });
      await insertCardChange(schema.client, {
        id: changeId,
        cardId,
        changeType: 'ATTACHMENT_ADDED',
        attachmentId,
      });
      await schema.client.query('COMMIT');
    });
    expect(await scalar('SELECT count(*) FROM attachments WHERE card_id = $1', [cardId])).toBe('1');
  });

  it('rejects, at COMMIT, an attachment whose change is never inserted, and rolls the transaction back', async () => {
    const p = await prepare();
    await inTransaction(async () => {
      await schema.client.query(...statement(p, { addedChangeId: uuidv7() }));
      await schema.expectViolation('COMMIT', [], {
        code: FOREIGN_KEY_VIOLATION,
        constraint: 'attachments_added_change_id_fkey',
      });
    });
    expect(await scalar('SELECT count(*) FROM attachments', [])).toBe(HOST.attachments);
  });

  it('deletes a card with its upload attempts and attachments, and keeps the users and the board', async () => {
    const p = await prepare();
    await accepts(...statement(p));
    await accepts(
      ...statement(p, {
        uploadAttemptId: (
          await insertUploadAttempt(schema.client, { cardId: p.cardId, status: 'FINALIZED' })
        ).uploadAttemptId,
        state: 'REMOVED',
        removedChangeId: p.removedChangeId,
      }),
    );
    const boards = await scalar('SELECT count(*) FROM boards', []);
    const users = await scalar('SELECT count(*) FROM users', []);
    await schema.client.query('DELETE FROM cards WHERE id = $1', [p.cardId]);
    expect(await scalar('SELECT count(*) FROM attachments', [])).toBe(HOST.attachments);
    expect(await scalar('SELECT count(*) FROM upload_attempts', [])).toBe(HOST.uploadAttempts);
    expect(await scalar('SELECT count(*) FROM card_changes', [])).toBe(HOST.changes);
    expect(await scalar('SELECT count(*) FROM boards', [])).toBe(boards);
    expect(await scalar('SELECT count(*) FROM users', [])).toBe(users);
  });
});

describe('Enums and columns of uploads and attachments (ERD §2.4, §2.8)', () => {
  it('declares the enum values in the ERD order', async () => {
    expect(await schema.enumValues('upload_attempt_status')).toEqual([
      'ISSUED',
      'STORED',
      'FINALIZED',
      'REJECTED',
      'EXPIRED',
    ]);
    expect(await schema.enumValues('attachment_state')).toEqual(['ACTIVE', 'REMOVED', 'PURGED']);
  });

  it('rejects a status or state that is not an enum value', async () => {
    const p = await prepare();
    await expect(schema.client.query(...statement(p, { state: 'DELETED' }))).rejects.toThrow(
      /invalid input value for enum attachment_state/,
    );
    await expect(
      schema.client.query("UPDATE upload_attempts SET status = 'DONE' WHERE id = $1", [
        p.uploadAttemptId,
      ]),
    ).rejects.toThrow(/invalid input value for enum upload_attempt_status/);
  });

  it('has the columns of upload_attempts with their types and nullability', async () => {
    const columns = await schema.columns('upload_attempts');
    const shape = Object.fromEntries(columns.map((c) => [c.name, [c.type, c.nullable]]));
    expect(shape).toMatchObject({
      id: ['uuid', false],
      card_id: ['uuid', false],
      actor_user_id: ['uuid', false],
      temp_object_key: ['text', false],
      declared_filename: ['text', false],
      status: ['upload_attempt_status', false],
      expires_at: ['timestamp with time zone', false],
      created_at: ['timestamp with time zone', false],
    });
  });

  it('has the columns of attachments with their types and nullability', async () => {
    const columns = await schema.columns('attachments');
    const shape = Object.fromEntries(columns.map((c) => [c.name, [c.type, c.nullable]]));
    expect(shape).toMatchObject({
      id: ['uuid', false],
      card_id: ['uuid', false],
      upload_attempt_id: ['uuid', false],
      original_filename: ['text', false],
      content_type: ['text', false],
      size_bytes: ['bigint', false],
      object_key: ['text', false],
      state: ['attachment_state', false],
      added_change_id: ['uuid', false],
      removed_change_id: ['uuid', true],
      purged_at: ['timestamp with time zone', true],
      created_at: ['timestamp with time zone', false],
    });
  });

  it('has exactly the three checks of this task on attachments and none on upload_attempts', async () => {
    const names = async (table: string): Promise<string[]> =>
      (await schema.constraints(table)).filter((c) => c.contype === 'c').map((c) => c.name);
    expect(await names('attachments')).toEqual([
      'attachments_content_type_allowed',
      'attachments_removed_change_id_iff_not_active',
      'attachments_size_bytes_range',
    ]);
    expect(await names('upload_attempts')).toEqual([]);
  });

  it('does not limit the number of active files per card (an application rule, ERD §5.3)', async () => {
    const { cardId } = await insertCard(schema.client);
    for (let i = 0; i < 6; i += 1) {
      await insertAttachment(schema.client, { cardId });
    }
    expect(
      await scalar("SELECT count(*) FROM attachments WHERE state = 'ACTIVE' AND card_id = $1", [
        cardId,
      ]),
    ).toBe('6');
  });
});
