// B1.6 comments (ERD §2.4 Comment and CommentVersion, §2.3 CardChange Constraints (last two items) and
// its commentId and commentVersionId columns, §3.4 items 29-30 and 36-37, §3.7 item 72, §5.1) on real
// PostgreSQL. Each rejected statement breaks exactly one constraint and is checked by SQLSTATE and
// constraint name, because PostgreSQL does not say which of two it reports; each is paired with a write
// it accepts. The catalog tests prove what a write cannot: every foreign key into the card subtree is
// ON DELETE CASCADE, DEFERRABLE and INITIALLY DEFERRED, and the one to users is RESTRICT.
import { uuidv7 } from '../../../src/common/ids/uuidv7';
import {
  insertCard,
  insertComment,
  insertCommentChange,
  insertCommentVersion,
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

const ASTRAL = '\u{20000}';
const WINDOW = new Date('2026-10-15T10:00:00Z');

const INSERT_VERSION =
  'INSERT INTO comment_versions (id, comment_id, version_no, body) VALUES ($1, $2, $3, $4)';
const INSERT_COMMENT =
  'INSERT INTO comments (id, card_id, author_user_id, current_version_no) VALUES ($1, $2, $3, 1)';
const INSERT_CHANGE = `INSERT INTO card_changes (id, card_id, sequence, change_type, actor_user_id,
    comment_id, comment_version_id, base_card_version, resulting_card_version, persisted_at,
    dispute_closes_at, finality)
  VALUES ($1, $2, $3, $4, $5, $6, $7, 0, 0, now(), $8, 'OPEN')`;

interface Context {
  cardId: string;
  userId: string;
  commentId: string;
  versionId: string;
  /** The next free sequence of the card (its CREATED change is 1). */
  next: () => number;
}

/** A card with its CREATED change, and a comment with its version 1 written by one user. */
async function context(): Promise<Context> {
  const userId = await insertUser(schema.client);
  const { cardId } = await insertCard(schema.client, { createdByUserId: userId });
  const { commentId, versionId } = await insertComment(schema.client, {
    cardId,
    authorUserId: userId,
  });
  let sequence = 1;
  return { cardId, userId, commentId, versionId, next: () => (sequence += 1) };
}

interface ChangeRow {
  changeType?: string;
  /** `undefined` is the context's comment; `null` is no comment. */
  commentId?: string | null;
  /** `undefined` and `null` are both no version. */
  commentVersionId?: string | null;
}

function changeStatement(c: Context, row: ChangeRow = {}): [sql: string, params: unknown[]] {
  return [
    INSERT_CHANGE,
    [
      uuidv7(),
      c.cardId,
      c.next(),
      row.changeType ?? 'COMMENT_DELETED',
      c.userId,
      row.commentId === undefined ? c.commentId : row.commentId,
      row.commentVersionId ?? null,
      WINDOW,
    ],
  ];
}

async function accepts([sql, params]: [string, unknown[]]): Promise<void> {
  const result = await schema.client.query(sql, params);
  expect(result.rowCount).toBe(1);
}

describe('CommentVersion.body is nonblank and at most 5,000 characters (ERD §2.4, §1.1)', () => {
  it('rejects an empty body and a blank one', async () => {
    const c = await context();
    for (const body of ['', '   ']) {
      await schema.expectViolation(INSERT_VERSION, [uuidv7(), c.commentId, c.next(), body], {
        code: CHECK_VIOLATION,
        constraint: 'comment_versions_body_nonblank',
      });
    }
  });

  it('accepts a body with text, and one with surrounding spaces', async () => {
    const c = await context();
    await accepts([INSERT_VERSION, [uuidv7(), c.commentId, 2, 'x']]);
    await accepts([INSERT_VERSION, [uuidv7(), c.commentId, 3, '  padded  ']]);
  });

  it('rejects 5,001 characters, ASCII and outside the BMP', async () => {
    const c = await context();
    for (const [index, unit] of ['a', ASTRAL].entries()) {
      await schema.expectViolation(
        INSERT_VERSION,
        [uuidv7(), c.commentId, index + 2, unit.repeat(5001)],
        { code: CHECK_VIOLATION, constraint: 'comment_versions_body_max_length' },
      );
    }
  });

  it('accepts exactly 5,000 code points, ASCII and outside the BMP', async () => {
    const c = await context();
    await accepts([INSERT_VERSION, [uuidv7(), c.commentId, 2, 'a'.repeat(5000)]]);
    await accepts([INSERT_VERSION, [uuidv7(), c.commentId, 3, ASTRAL.repeat(5000)]]);
  });

  it('requires a body (NOT NULL)', async () => {
    const body = (await schema.columns('comment_versions')).find(
      (column) => column.name === 'body',
    );
    expect(body).toMatchObject({ nullable: false });
  });
});

describe('CommentVersion (commentId, versionNo) is unique (ERD §2.4, §3.4 item 30)', () => {
  it('rejects a second version with the same number on one comment', async () => {
    const c = await context();
    await schema.expectViolation(INSERT_VERSION, [uuidv7(), c.commentId, 1, 'again'], {
      code: UNIQUE_VIOLATION,
      constraint: 'comment_versions_comment_id_version_no_key',
    });
  });

  it('accepts the same number on another comment, and the next number on the same comment', async () => {
    const c = await context();
    await accepts([INSERT_VERSION, [uuidv7(), c.commentId, 2, 'second']]);
    const other = await insertComment(schema.client, { cardId: c.cardId });
    expect(other.versionId).not.toBe(c.versionId);
    expect(await scalar('SELECT count(*) FROM comment_versions WHERE version_no = 1', [])).toBe(
      '2',
    );
  });

  it('has the unique on exactly (comment_id, version_no)', async () => {
    // Prisma creates a unique index here, not a constraint, so the index reader is the evidence.
    const index = (await schema.indexes('comment_versions')).find(
      (i) => i.name === 'comment_versions_comment_id_version_no_key',
    );
    expect(index).toMatchObject({ unique: true, keys: ['comment_id', 'version_no'] });
  });
});

describe('CardChange.commentVersionId is unique, commentId is not (ERD §2.3, §3.4 items 36-37)', () => {
  it('rejects two changes that created the same comment version', async () => {
    const c = await context();
    const edited = await insertCommentVersion(schema.client, { commentId: c.commentId });
    await accepts(changeStatement(c, { changeType: 'COMMENT_EDITED', commentVersionId: edited }));
    await schema.expectViolation(
      ...changeStatement(c, { changeType: 'COMMENT_EDITED', commentVersionId: edited }),
      { code: UNIQUE_VIOLATION, constraint: 'card_changes_comment_version_id_key' },
    );
  });

  it('accepts a different version per change, and any number of changes without a version', async () => {
    const c = await context();
    for (let i = 0; i < 2; i += 1) {
      const version = await insertCommentVersion(schema.client, { commentId: c.commentId });
      await accepts(
        changeStatement(c, { changeType: 'COMMENT_EDITED', commentVersionId: version }),
      );
    }
    await accepts(changeStatement(c, { changeType: 'COMMENT_DELETED' }));
    await accepts(changeStatement(c, { changeType: 'COMMENT_DELETED' }));
  });

  it('accepts many changes for one comment: two edits and a deletion (commentId is not unique)', async () => {
    const c = await context();
    const v2 = await insertCommentVersion(schema.client, { commentId: c.commentId });
    const v3 = await insertCommentVersion(schema.client, { commentId: c.commentId });
    await insertCommentChange(schema.client, {
      cardId: c.cardId,
      commentId: c.commentId,
      commentVersionId: v2,
    });
    await insertCommentChange(schema.client, {
      cardId: c.cardId,
      commentId: c.commentId,
      commentVersionId: v3,
    });
    await insertCommentChange(schema.client, {
      cardId: c.cardId,
      commentId: c.commentId,
      changeType: 'COMMENT_DELETED',
    });
    expect(
      await scalar('SELECT count(*) FROM card_changes WHERE comment_id = $1', [c.commentId]),
    ).toBe('3');
    const indexes = await schema.indexes('card_changes');
    expect(indexes.filter((i) => i.unique && i.keys.includes('comment_id'))).toEqual([]);
    expect(indexes.find((i) => i.name === 'card_changes_comment_version_id_key')).toMatchObject({
      unique: true,
      keys: ['comment_version_id'],
    });
  });
});

describe('A comment edit names its version (ERD §2.3 Constraints, last item)', () => {
  const CHECK = 'card_changes_comment_version_id_required_for_edit';

  it('rejects COMMENT_EDITED without a comment version', async () => {
    const c = await context();
    await schema.expectViolation(...changeStatement(c, { changeType: 'COMMENT_EDITED' }), {
      code: CHECK_VIOLATION,
      constraint: CHECK,
    });
  });

  it('accepts COMMENT_EDITED with a comment version', async () => {
    const c = await context();
    const edited = await insertCommentVersion(schema.client, { commentId: c.commentId });
    await accepts(changeStatement(c, { changeType: 'COMMENT_EDITED', commentVersionId: edited }));
    expect(
      await scalar('SELECT comment_version_id FROM card_changes WHERE comment_id = $1', [
        c.commentId,
      ]),
    ).toBe(edited);
  });

  it('accepts COMMENT_DELETED without a version, which creates none', async () => {
    const c = await context();
    await accepts(changeStatement(c, { changeType: 'COMMENT_DELETED' }));
  });
});

describe('A comment edit or deletion names its comment (ERD §2.3 Constraints, fourth item)', () => {
  const CHECK = 'card_changes_comment_id_required_for_comment_changes';

  it('rejects COMMENT_DELETED without a comment', async () => {
    const c = await context();
    await schema.expectViolation(
      ...changeStatement(c, { changeType: 'COMMENT_DELETED', commentId: null }),
      { code: CHECK_VIOLATION, constraint: CHECK },
    );
  });

  it('rejects COMMENT_EDITED that has a version but no comment', async () => {
    const c = await context();
    const edited = await insertCommentVersion(schema.client, { commentId: c.commentId });
    await schema.expectViolation(
      ...changeStatement(c, {
        changeType: 'COMMENT_EDITED',
        commentId: null,
        commentVersionId: edited,
      }),
      { code: CHECK_VIOLATION, constraint: CHECK },
    );
  });

  it('accepts COMMENT_DELETED with a comment, and a change of another type without one', async () => {
    const c = await context();
    await accepts(changeStatement(c, { changeType: 'COMMENT_DELETED' }));
    await accepts(changeStatement(c, { changeType: 'STARTED', commentId: null }));
  });
});

describe('Card subtree foreign keys of the comments (ERD §5.1, §3.4 items 29, 30, 36, 37)', () => {
  const CASCADING = [
    ['comments', 'comments_card_id_fkey', 'cards'],
    ['comment_versions', 'comment_versions_comment_id_fkey', 'comments'],
    ['card_changes', 'card_changes_comment_id_fkey', 'comments'],
    ['card_changes', 'card_changes_comment_version_id_fkey', 'comment_versions'],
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

  it('declares the foreign key to users as RESTRICT and not deferrable', async () => {
    const foreignKey = (await schema.constraints('comments')).find(
      (c) => c.name === 'comments_author_user_id_fkey',
    );
    expect(foreignKey).toMatchObject({
      contype: 'f',
      referencesTable: 'users',
      deleteAction: 'r',
      deferrable: false,
    });
  });

  it('rejects a comment for a card that does not exist, and a version for a comment that does not', async () => {
    const userId = await insertUser(schema.client);
    await schema.expectViolation(INSERT_COMMENT, [uuidv7(), uuidv7(), userId], {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'comments_card_id_fkey',
    });
    await schema.expectViolation(INSERT_VERSION, [uuidv7(), uuidv7(), 1, 'orphan'], {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'comment_versions_comment_id_fkey',
    });
  });

  it('rejects a change for a comment or a version that does not exist', async () => {
    const c = await context();
    await schema.expectViolation(...changeStatement(c, { commentId: uuidv7() }), {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'card_changes_comment_id_fkey',
    });
    await schema.expectViolation(
      ...changeStatement(c, { changeType: 'COMMENT_EDITED', commentVersionId: uuidv7() }),
      { code: FOREIGN_KEY_VIOLATION, constraint: 'card_changes_comment_version_id_fkey' },
    );
  });

  it('accepts the version before its comment, and the change before its version, in one transaction', async () => {
    const userId = await insertUser(schema.client);
    const { cardId } = await insertCard(schema.client, { createdByUserId: userId });
    const commentId = uuidv7();
    const editedId = uuidv7();
    const c: Context = { cardId, userId, commentId, versionId: editedId, next: () => 2 };
    await inTransaction(async () => {
      // The change points at a version, the version at a comment, and neither exists yet: each
      // reference is checked at COMMIT.
      await schema.client.query(
        ...changeStatement(c, { changeType: 'COMMENT_EDITED', commentVersionId: editedId }),
      );
      await schema.client.query(INSERT_VERSION, [editedId, commentId, 2, 'edited']);
      await schema.client.query(INSERT_VERSION, [uuidv7(), commentId, 1, 'first']);
      await schema.client.query(INSERT_COMMENT, [commentId, cardId, userId]);
      await schema.client.query('COMMIT');
    });
    expect(
      await scalar('SELECT count(*) FROM comment_versions WHERE comment_id = $1', [commentId]),
    ).toBe('2');
  });

  it('rejects, at COMMIT, a change whose version is never inserted, and rolls the transaction back', async () => {
    const c = await context();
    const missing = uuidv7();
    await inTransaction(async () => {
      await schema.client.query(
        ...changeStatement(c, { changeType: 'COMMENT_EDITED', commentVersionId: missing }),
      );
      await schema.expectViolation('COMMIT', [], {
        code: FOREIGN_KEY_VIOLATION,
        constraint: 'card_changes_comment_version_id_fkey',
      });
    });
    expect(await scalar('SELECT count(*) FROM card_changes WHERE card_id = $1', [c.cardId])).toBe(
      '1',
    );
  });

  it('deletes a card with its comments, versions and comment changes, and keeps the users and the board', async () => {
    const c = await context();
    const edited = await insertCommentVersion(schema.client, { commentId: c.commentId });
    await insertCommentChange(schema.client, {
      cardId: c.cardId,
      commentId: c.commentId,
      commentVersionId: edited,
    });
    await insertCommentChange(schema.client, {
      cardId: c.cardId,
      commentId: c.commentId,
      changeType: 'COMMENT_DELETED',
    });
    const board = await scalar('SELECT count(*) FROM boards', []);
    const users = await scalar('SELECT count(*) FROM users', []);
    await schema.client.query('DELETE FROM cards WHERE id = $1', [c.cardId]);
    expect(await scalar('SELECT count(*) FROM comments', [])).toBe('0');
    expect(await scalar('SELECT count(*) FROM comment_versions', [])).toBe('0');
    expect(await scalar('SELECT count(*) FROM card_changes', [])).toBe('0');
    expect(await scalar('SELECT count(*) FROM boards', [])).toBe(board);
    expect(await scalar('SELECT count(*) FROM users', [])).toBe(users);
  });
});

describe('Comment (ERD §2.4, §3.7 item 72)', () => {
  it('rejects deleting the author of a comment (RESTRICT)', async () => {
    const authorUserId = await insertUser(schema.client);
    await insertComment(schema.client, { authorUserId });
    await schema.expectViolation('DELETE FROM users WHERE id = $1', [authorUserId], {
      code: RESTRICT_VIOLATION,
      constraint: 'comments_author_user_id_fkey',
    });
  });

  it('accepts deleting a user who wrote no comment', async () => {
    const lonely = await insertUser(schema.client);
    await insertComment(schema.client);
    await schema.client.query('DELETE FROM users WHERE id = $1', [lonely]);
    expect(await scalar('SELECT count(*) FROM users WHERE id = $1', [lonely])).toBe('0');
  });

  it('keeps the contents of a deleted comment in its versions', async () => {
    const { commentId } = await insertComment(schema.client, {
      body: 'kept',
      deletedAt: new Date(),
    });
    expect(
      await scalar('SELECT body FROM comment_versions WHERE comment_id = $1', [commentId]),
    ).toBe('kept');
    expect(await scalar('SELECT (deleted_at IS NOT NULL)::text FROM comments', [])).toBe('true');
  });

  it('has current_version_no NOT NULL and deleted_at nullable', async () => {
    const columns = await schema.columns('comments');
    const nullable = (name: string): boolean | undefined =>
      columns.find((column) => column.name === name)?.nullable;
    expect(nullable('current_version_no')).toBe(false);
    expect(nullable('deleted_at')).toBe(true);
    expect(nullable('author_user_id')).toBe(false);
    expect(nullable('card_id')).toBe(false);
  });

  it('has exactly the four checks of this task on comment_versions and card_changes', async () => {
    const names = async (table: string): Promise<string[]> =>
      (await schema.constraints(table)).filter((c) => c.contype === 'c').map((c) => c.name);
    expect(await names('comment_versions')).toEqual([
      'comment_versions_body_max_length',
      'comment_versions_body_nonblank',
    ]);
    expect(await names('comments')).toEqual([]);
    expect((await names('card_changes')).filter((name) => name.includes('comment'))).toEqual([
      'card_changes_comment_id_required_for_comment_changes',
      'card_changes_comment_version_id_required_for_edit',
    ]);
  });
});
