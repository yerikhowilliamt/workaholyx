// B1.5 boards and cards (ERD §2.3, §3.3 items 20-21 and 27-28, §5.1, §5.2) on real PostgreSQL:
// Board, Card and UserBoardPreference. Every object has one write PostgreSQL must reject (SQLSTATE
// plus constraint name) and one it must accept. Rows are inserted with raw SQL; deferred
// constraints are proven with explicit transactions on the one connection of the schema session
// (BEGIN ... COMMIT), because a deferred check fires at COMMIT, not at the statement. The card
// change table is in card-changes.int-spec.ts.
import { uuidv7 } from '../../../src/common/ids/uuidv7';
import {
  insertBoard,
  insertCard,
  insertCardChange,
  insertUser,
  insertWorkspace,
} from '../../support/fixtures';
import { openSchemaSession, type SchemaSession } from '../../support/schema';
import { connectTestDatabase, type TestDatabase } from '../database';

jest.setTimeout(30_000);

const UNIQUE_VIOLATION = '23505';
const CHECK_VIOLATION = '23514';
const FOREIGN_KEY_VIOLATION = '23503';
// ON DELETE RESTRICT raises restrict_violation; NO ACTION would raise 23503 at statement end.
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

type Statement = [sql: string, params: unknown[]];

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

/** Runs `body` in a transaction and returns; the caller COMMITs or lets the helper roll back. */
async function inTransaction(body: () => Promise<void>): Promise<void> {
  await schema.client.query('BEGIN');
  try {
    await body();
  } catch (error: unknown) {
    await schema.client.query('ROLLBACK');
    throw error;
  }
}

interface Scope {
  userId: string;
  workspaceId: string;
  boardId: string;
}

async function scope(): Promise<Scope> {
  const userId = await insertUser(schema.client);
  const workspaceId = await insertWorkspace(schema.client, { createdByUserId: userId });
  const boardId = await insertBoard(schema.client, { workspaceId, createdByUserId: userId });
  return { userId, workspaceId, boardId };
}

// ===== Board =====

const INSERT_BOARD = `INSERT INTO boards (id, workspace_id, name, description, status, archived_at,
    archived_by_user_id, created_by_user_id, updated_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())`;

function boardStatement(
  s: Pick<Scope, 'userId' | 'workspaceId'>,
  overrides: {
    name?: string;
    description?: string | null;
    archivedAt?: Date | null;
    archivedByUserId?: string | null;
  } = {},
): Statement {
  return [
    INSERT_BOARD,
    [
      uuidv7(),
      s.workspaceId,
      overrides.name ?? 'Board',
      overrides.description ?? null,
      'ACTIVE',
      overrides.archivedAt ?? null,
      overrides.archivedByUserId ?? null,
      s.userId,
    ],
  ];
}

// ERD §1.1: nonblank is btrim(col) <> '' and the limits count code points (char_length), not bytes.
// U+20000 is outside the Basic Multilingual Plane: two UTF-16 units, one code point.
const ASTRAL = '\u{20000}';

describe('Board checks (ERD §2.3)', () => {
  it.each([
    ['boards_name_nonblank', '   '],
    ['boards_name_nonblank', ''],
    ['boards_name_max_length', 'a'.repeat(101)],
    ['boards_name_max_length', ASTRAL.repeat(101)],
  ])('rejects a name that breaks %s (%#)', async (constraint, name) => {
    const s = await scope();
    await schema.expectViolation(...boardStatement(s, { name }), {
      code: CHECK_VIOLATION,
      constraint,
    });
  });

  it('accepts a name of 100 code points, ASCII or outside the BMP, and a trimmed short one', async () => {
    const s = await scope();
    await accepts(boardStatement(s, { name: 'a'.repeat(100) }));
    await accepts(boardStatement(s, { name: ASTRAL.repeat(100) }));
    await accepts(boardStatement(s, { name: 'B' }));
  });

  it('rejects a description of 1,001 code points and accepts 1,000 and NULL', async () => {
    const s = await scope();
    await schema.expectViolation(...boardStatement(s, { description: 'a'.repeat(1001) }), {
      code: CHECK_VIOLATION,
      constraint: 'boards_description_max_length',
    });
    await schema.expectViolation(...boardStatement(s, { description: ASTRAL.repeat(1001) }), {
      code: CHECK_VIOLATION,
      constraint: 'boards_description_max_length',
    });
    await accepts(boardStatement(s, { description: 'a'.repeat(1000) }));
    await accepts(boardStatement(s, { description: ASTRAL.repeat(1000) }));
    await accepts(boardStatement(s, { description: null }));
  });

  it('rejects archivedByUserId without archivedAt and archivedAt without archivedByUserId', async () => {
    const s = await scope();
    await schema.expectViolation(...boardStatement(s, { archivedByUserId: s.userId }), {
      code: CHECK_VIOLATION,
      constraint: 'boards_archived_by_user_id_with_archived_at',
    });
    await schema.expectViolation(...boardStatement(s, { archivedAt: new Date() }), {
      code: CHECK_VIOLATION,
      constraint: 'boards_archived_by_user_id_with_archived_at',
    });
  });

  it('accepts both archive columns set and both NULL', async () => {
    const s = await scope();
    await accepts(boardStatement(s, { archivedAt: new Date(), archivedByUserId: s.userId }));
    await accepts(boardStatement(s));
  });

  it('starts boardRevision at 0 and has the unique (id, workspace_id) as composite FK target', async () => {
    const s = await scope();
    expect(await scalar('SELECT board_revision FROM boards WHERE id = $1', [s.boardId])).toBe('0');
    const unique = (await schema.indexes('boards')).find(
      (index) => index.name === 'boards_id_workspace_id_key',
    );
    expect(unique).toMatchObject({ unique: true, keys: ['id', 'workspace_id'] });
  });

  it('lists the enum values of ERD §2.8', async () => {
    expect(await schema.enumValues('board_status')).toEqual(['ACTIVE', 'ARCHIVED']);
    expect(await schema.enumValues('board_sort_mode')).toEqual(['MANUAL', 'AUTOMATIC']);
    expect(await schema.enumValues('card_priority')).toEqual(['LOW', 'NORMAL', 'HIGH']);
  });
});

// ===== Card =====

const INSERT_CARD = `INSERT INTO cards (id, board_id, workspace_id, title, description, status,
    revision_requested, column_position, effective_completed_at, outcome_change_id,
    assignee_user_id, created_by_user_id, updated_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now())`;

interface CardRow {
  id?: string;
  workspaceId?: string;
  title?: string;
  description?: string | null;
  status?: string;
  revisionRequested?: boolean;
  columnPosition?: number;
  effectiveCompletedAt?: Date | null;
  outcomeChangeId?: string | null;
  createdByUserId?: string;
}

function cardStatement(s: Scope, row: CardRow = {}): Statement {
  return [
    INSERT_CARD,
    [
      row.id ?? uuidv7(),
      s.boardId,
      row.workspaceId ?? s.workspaceId,
      row.title ?? 'Card',
      row.description ?? null,
      row.status ?? 'TO_DO',
      row.revisionRequested ?? false,
      row.columnPosition ?? 1,
      row.effectiveCompletedAt ?? null,
      row.outcomeChangeId ?? null,
      s.userId,
      row.createdByUserId ?? s.userId,
    ],
  ];
}

/** A real change ID that no card uses as its outcome, so only the CHECK under test can fail. */
async function spareChange(s: Scope): Promise<string> {
  const { changeId } = await insertCard(schema.client, {
    boardId: s.boardId,
    workspaceId: s.workspaceId,
    createdByUserId: s.userId,
  });
  return changeId;
}

describe('Card checks (ERD §2.3)', () => {
  it.each([
    ['cards_title_nonblank', '   '],
    ['cards_title_nonblank', ''],
    ['cards_title_max_length', 'a'.repeat(201)],
    ['cards_title_max_length', ASTRAL.repeat(201)],
  ])('rejects a title that breaks %s (%#)', async (constraint, title) => {
    const s = await scope();
    await schema.expectViolation(...cardStatement(s, { title }), {
      code: CHECK_VIOLATION,
      constraint,
    });
  });

  it('accepts a title of 200 code points, ASCII or outside the BMP', async () => {
    const s = await scope();
    await accepts(cardStatement(s, { title: 'a'.repeat(200), columnPosition: 1 }));
    await accepts(cardStatement(s, { title: ASTRAL.repeat(200), columnPosition: 2 }));
  });

  it('rejects a description of 10,001 code points and accepts 10,000 and NULL', async () => {
    const s = await scope();
    await schema.expectViolation(...cardStatement(s, { description: 'a'.repeat(10001) }), {
      code: CHECK_VIOLATION,
      constraint: 'cards_description_max_length',
    });
    await schema.expectViolation(...cardStatement(s, { description: ASTRAL.repeat(10001) }), {
      code: CHECK_VIOLATION,
      constraint: 'cards_description_max_length',
    });
    await accepts(cardStatement(s, { description: 'a'.repeat(10000), columnPosition: 1 }));
    await accepts(cardStatement(s, { description: ASTRAL.repeat(10000), columnPosition: 2 }));
    await accepts(cardStatement(s, { description: null, columnPosition: 3 }));
  });

  it('rejects revisionRequested outside IN_PROGRESS and accepts it in IN_PROGRESS', async () => {
    const s = await scope();
    for (const status of ['TO_DO', 'AWAITING_REVIEW', 'IN_REVIEW']) {
      await schema.expectViolation(...cardStatement(s, { status, revisionRequested: true }), {
        code: CHECK_VIOLATION,
        constraint: 'cards_revision_requested_in_progress',
      });
    }
    await accepts(cardStatement(s, { status: 'IN_PROGRESS', revisionRequested: true }));
    await accepts(cardStatement(s, { status: 'TO_DO', revisionRequested: false }));
  });

  it('rejects DONE without effectiveCompletedAt and accepts it with one', async () => {
    const s = await scope();
    // The outcome is real, so the done-instant check is the only one that fails.
    const outcome = await spareChange(s);
    await schema.expectViolation(
      ...cardStatement(s, { status: 'DONE', outcomeChangeId: outcome, effectiveCompletedAt: null }),
      { code: CHECK_VIOLATION, constraint: 'cards_done_effective_completed_at' },
    );
    await accepts(
      cardStatement(s, {
        status: 'DONE',
        outcomeChangeId: outcome,
        effectiveCompletedAt: new Date(),
      }),
    );
  });

  it('rejects an outcomeChangeId on a card that is not DONE or CANCELLED', async () => {
    const s = await scope();
    const outcome = await spareChange(s);
    for (const status of ['TO_DO', 'IN_PROGRESS', 'AWAITING_REVIEW', 'IN_REVIEW']) {
      await schema.expectViolation(...cardStatement(s, { status, outcomeChangeId: outcome }), {
        code: CHECK_VIOLATION,
        constraint: 'cards_outcome_change_iff_done_or_cancelled',
      });
    }
  });

  it('rejects a DONE or CANCELLED card without an outcomeChangeId', async () => {
    const s = await scope();
    await schema.expectViolation(
      ...cardStatement(s, { status: 'DONE', effectiveCompletedAt: new Date() }),
      { code: CHECK_VIOLATION, constraint: 'cards_outcome_change_iff_done_or_cancelled' },
    );
    await schema.expectViolation(...cardStatement(s, { status: 'CANCELLED' }), {
      code: CHECK_VIOLATION,
      constraint: 'cards_outcome_change_iff_done_or_cancelled',
    });
  });

  it('accepts DONE and CANCELLED with an outcome and the other statuses without one', async () => {
    const s = await scope();
    await accepts(
      cardStatement(s, {
        status: 'DONE',
        outcomeChangeId: await spareChange(s),
        effectiveCompletedAt: new Date(),
        columnPosition: 1,
      }),
    );
    await accepts(
      cardStatement(s, {
        status: 'CANCELLED',
        outcomeChangeId: await spareChange(s),
        columnPosition: 1,
      }),
    );
    for (const status of ['TO_DO', 'IN_PROGRESS', 'AWAITING_REVIEW', 'IN_REVIEW']) {
      await accepts(cardStatement(s, { status, columnPosition: 100 }));
    }
  });

  it('rejects two cards with the same outcomeChangeId and accepts one each', async () => {
    const s = await scope();
    const first = await spareChange(s);
    const second = await spareChange(s);
    await accepts(
      cardStatement(s, {
        status: 'CANCELLED',
        outcomeChangeId: first,
        columnPosition: 1,
      }),
    );
    await schema.expectViolation(
      ...cardStatement(s, { status: 'CANCELLED', outcomeChangeId: first, columnPosition: 2 }),
      { code: UNIQUE_VIOLATION, constraint: 'cards_outcome_change_id_key' },
    );
    await accepts(
      cardStatement(s, { status: 'CANCELLED', outcomeChangeId: second, columnPosition: 2 }),
    );
  });

  it('defaults to TO_DO, NORMAL, no revision request and version 0', async () => {
    const s = await scope();
    const id = await accepts(cardStatement(s));
    const row = await schema.client.query(
      'SELECT status, priority, revision_requested, version FROM cards WHERE id = $1',
      [id],
    );
    expect(row.rows[0]).toEqual({
      status: 'TO_DO',
      priority: 'NORMAL',
      revision_requested: false,
      version: '0',
    });
  });
});

describe('Card composite foreign key to the board (ERD §1.2, §2.3, §3.3 item 21)', () => {
  const COMPOSITE_FK = 'cards_board_id_workspace_id_fkey';

  it('declares (board_id, workspace_id) against boards (id, workspace_id), restrict, immediate', async () => {
    const foreignKey = (await schema.constraints('cards')).find((c) => c.name === COMPOSITE_FK);
    expect(foreignKey).toMatchObject({
      contype: 'f',
      columns: ['board_id', 'workspace_id'],
      referencesTable: 'boards',
      deleteAction: 'r',
      deferrable: false,
    });
  });

  it('accepts a card whose workspace is the workspace of its board', async () => {
    const s = await scope();
    await accepts(cardStatement(s));
  });

  it('rejects a card on a board of another workspace', async () => {
    const s = await scope();
    const otherWorkspaceId = await insertWorkspace(schema.client, { createdByUserId: s.userId });
    await schema.expectViolation(...cardStatement(s, { workspaceId: otherWorkspaceId }), {
      code: FOREIGN_KEY_VIOLATION,
      constraint: COMPOSITE_FK,
    });
    expect(await scalar('SELECT count(*) FROM cards', [])).toBe('0');
  });

  it('rejects deleting a board or a workspace that a card references', async () => {
    const s = await scope();
    await accepts(cardStatement(s));
    await schema.expectViolation('DELETE FROM boards WHERE id = $1', [s.boardId], {
      code: RESTRICT_VIOLATION,
      constraint: COMPOSITE_FK,
    });
    await schema.expectViolation('DELETE FROM workspaces WHERE id = $1', [s.workspaceId], {
      code: RESTRICT_VIOLATION,
      constraint: 'boards_workspace_id_fkey',
    });
  });
});

// Each case uses a user that only the column under test references, so the constraint PostgreSQL
// names is not ambiguous; the other user columns point at the scope's user.
describe('Board and card foreign keys to users (ERD §3.7 items 61-63 and 65, §5.1)', () => {
  const SET_REVIEWER = 'UPDATE cards SET reviewer_user_id = $1 WHERE id = $2';

  it('rejects a board created by an unknown user, accepts a known one, and restricts deleting it', async () => {
    const s = await scope();
    const constraint = 'boards_created_by_user_id_fkey';
    await schema.expectViolation(...boardStatement({ ...s, userId: uuidv7() }), {
      code: FOREIGN_KEY_VIOLATION,
      constraint,
    });
    expect(await scalar('SELECT count(*) FROM boards', [])).toBe('1');

    const creatorId = await insertUser(schema.client);
    await accepts(boardStatement({ ...s, userId: creatorId }));
    await schema.expectViolation('DELETE FROM users WHERE id = $1', [creatorId], {
      code: RESTRICT_VIOLATION,
      constraint,
    });
    expect(await scalar('SELECT count(*) FROM users WHERE id = $1', [creatorId])).toBe('1');
  });

  it('rejects a board archived by an unknown user, accepts a known one, and restricts deleting it', async () => {
    const s = await scope();
    const constraint = 'boards_archived_by_user_id_fkey';
    const archivedAt = new Date('2026-10-15T10:00:00Z');
    await schema.expectViolation(...boardStatement(s, { archivedAt, archivedByUserId: uuidv7() }), {
      code: FOREIGN_KEY_VIOLATION,
      constraint,
    });
    expect(await scalar('SELECT count(*) FROM boards', [])).toBe('1');

    const archiverId = await insertUser(schema.client);
    await accepts(boardStatement(s, { archivedAt, archivedByUserId: archiverId }));
    await schema.expectViolation('DELETE FROM users WHERE id = $1', [archiverId], {
      code: RESTRICT_VIOLATION,
      constraint,
    });
    expect(await scalar('SELECT count(*) FROM users WHERE id = $1', [archiverId])).toBe('1');
  });

  it('rejects a card created by an unknown user, accepts a known one, and restricts deleting it', async () => {
    const s = await scope();
    const constraint = 'cards_created_by_user_id_fkey';
    await schema.expectViolation(...cardStatement(s, { createdByUserId: uuidv7() }), {
      code: FOREIGN_KEY_VIOLATION,
      constraint,
    });
    expect(await scalar('SELECT count(*) FROM cards', [])).toBe('0');

    const creatorId = await insertUser(schema.client);
    await accepts(cardStatement(s, { createdByUserId: creatorId }));
    await schema.expectViolation('DELETE FROM users WHERE id = $1', [creatorId], {
      code: RESTRICT_VIOLATION,
      constraint,
    });
    expect(await scalar('SELECT count(*) FROM users WHERE id = $1', [creatorId])).toBe('1');
  });

  it('rejects an unknown reviewer, accepts a known one, and restricts deleting it', async () => {
    const s = await scope();
    const constraint = 'cards_reviewer_user_id_fkey';
    const cardId = await accepts(cardStatement(s));
    await schema.expectViolation(SET_REVIEWER, [uuidv7(), cardId], {
      code: FOREIGN_KEY_VIOLATION,
      constraint,
    });
    expect(await scalar('SELECT reviewer_user_id FROM cards WHERE id = $1', [cardId])).toBeNull();

    const reviewerId = await insertUser(schema.client);
    const updated = await schema.client.query(SET_REVIEWER, [reviewerId, cardId]);
    expect(updated.rowCount).toBe(1);
    await schema.expectViolation('DELETE FROM users WHERE id = $1', [reviewerId], {
      code: RESTRICT_VIOLATION,
      constraint,
    });
    expect(await scalar('SELECT reviewer_user_id FROM cards WHERE id = $1', [cardId])).toBe(
      reviewerId,
    );
  });
});

describe('Card (board_id, status, column_position) is DEFERRABLE INITIALLY DEFERRED (ERD §5.2)', () => {
  const UNIQUE = 'cards_board_id_status_column_position_key';

  async function twoCards(s: Scope): Promise<{ first: string; second: string }> {
    const first = await accepts(cardStatement(s, { columnPosition: 1 }));
    const second = await accepts(cardStatement(s, { columnPosition: 2 }));
    return { first, second };
  }

  async function positions(s: Scope): Promise<Record<string, number>> {
    const result = await schema.client.query<{ id: string; column_position: number }>(
      'SELECT id, column_position FROM cards WHERE board_id = $1',
      [s.boardId],
    );
    return Object.fromEntries(result.rows.map((row) => [row.id, row.column_position]));
  }

  it('is a unique constraint that the catalog shows as deferrable and initially deferred', async () => {
    const constraint = (await schema.constraints('cards')).find((c) => c.name === UNIQUE);
    expect(constraint).toMatchObject({
      contype: 'u',
      columns: ['board_id', 'status', 'column_position'],
      deferrable: true,
      deferred: true,
    });
  });

  it('commits two cards that swap column_position inside one transaction', async () => {
    const s = await scope();
    const { first, second } = await twoCards(s);
    await inTransaction(async () => {
      // After the first UPDATE both cards hold position 2: an immediate unique would fail here.
      await schema.client.query('UPDATE cards SET column_position = 2 WHERE id = $1', [first]);
      await schema.client.query('UPDATE cards SET column_position = 1 WHERE id = $1', [second]);
      await schema.client.query('COMMIT');
    });
    expect(await positions(s)).toEqual({ [first]: 2, [second]: 1 });
  });

  it('shifts a dense column by one inside one transaction', async () => {
    const s = await scope();
    const ids: string[] = [];
    for (let position = 1; position <= 4; position += 1) {
      ids.push(await accepts(cardStatement(s, { columnPosition: position })));
    }
    await inTransaction(async () => {
      await schema.client.query(
        `UPDATE cards SET column_position = column_position + 1
          WHERE board_id = $1 AND status = 'TO_DO'`,
        [s.boardId],
      );
      await schema.client.query('COMMIT');
    });
    expect(Object.values(await positions(s)).sort()).toEqual([2, 3, 4, 5]);
  });

  it('rejects the same duplicate at COMMIT and rolls the transaction back', async () => {
    const s = await scope();
    const { first, second } = await twoCards(s);
    await inTransaction(async () => {
      // The statement succeeds: the check is deferred.
      await schema.client.query('UPDATE cards SET column_position = 1 WHERE id = $1', [second]);
      await schema.expectViolation('COMMIT', [], { code: UNIQUE_VIOLATION, constraint: UNIQUE });
    });
    expect(await positions(s)).toEqual({ [first]: 1, [second]: 2 });
  });

  it('rejects a duplicate inserted in autocommit when its statement commits', async () => {
    const s = await scope();
    await accepts(cardStatement(s, { columnPosition: 1 }));
    await schema.expectViolation(...cardStatement(s, { columnPosition: 1 }), {
      code: UNIQUE_VIOLATION,
      constraint: UNIQUE,
    });
  });

  it('fails at the statement once the constraint is set IMMEDIATE (it is deferrable, not only deferred)', async () => {
    const s = await scope();
    const { first, second } = await twoCards(s);
    await inTransaction(async () => {
      await schema.client.query(`SET CONSTRAINTS "${UNIQUE}" IMMEDIATE`);
      await schema.expectViolation('UPDATE cards SET column_position = 2 WHERE id = $1', [first], {
        code: UNIQUE_VIOLATION,
        constraint: UNIQUE,
      });
      await schema.client.query('ROLLBACK');
    });
    expect(await positions(s)).toEqual({ [first]: 1, [second]: 2 });
  });

  it('accepts the same position in another status and on another board', async () => {
    const s = await scope();
    await accepts(cardStatement(s, { status: 'TO_DO', columnPosition: 1 }));
    await accepts(cardStatement(s, { status: 'IN_PROGRESS', columnPosition: 1 }));
    const otherBoardId = await insertBoard(schema.client, {
      workspaceId: s.workspaceId,
      createdByUserId: s.userId,
    });
    await accepts(cardStatement({ ...s, boardId: otherBoardId }, { columnPosition: 1 }));
  });
});

describe('Card outcome change is a deferred foreign key (ERD §5.1, §3.3 item 25)', () => {
  const OUTCOME_FK = 'cards_outcome_change_id_fkey';

  it('inserts a DONE card together with its outcome change in one transaction', async () => {
    const s = await scope();
    const cardId = uuidv7();
    const outcomeChangeId = uuidv7();
    await inTransaction(async () => {
      // The card points at a change that does not exist yet, and the change at a card that
      // already exists: the first reference is checked at COMMIT.
      await schema.client.query(
        ...cardStatement(s, {
          id: cardId,
          status: 'DONE',
          outcomeChangeId,
          effectiveCompletedAt: new Date(),
        }),
      );
      await insertCardChange(schema.client, {
        id: outcomeChangeId,
        cardId,
        changeType: 'APPROVED',
        actorUserId: s.userId,
      });
      await schema.client.query('COMMIT');
    });
    expect(await scalar('SELECT outcome_change_id FROM cards WHERE id = $1', [cardId])).toBe(
      outcomeChangeId,
    );
  });

  it('inserts the change first and the card second in one transaction', async () => {
    const s = await scope();
    const cardId = uuidv7();
    const outcomeChangeId = uuidv7();
    await inTransaction(async () => {
      // card_changes.card_id is deferred too, so the change may precede its card.
      await insertCardChange(schema.client, {
        id: outcomeChangeId,
        cardId,
        changeType: 'APPROVED',
        actorUserId: s.userId,
      });
      await schema.client.query(
        ...cardStatement(s, {
          id: cardId,
          status: 'DONE',
          outcomeChangeId,
          effectiveCompletedAt: new Date(),
        }),
      );
      await schema.client.query('COMMIT');
    });
    expect(await scalar('SELECT count(*) FROM cards WHERE id = $1', [cardId])).toBe('1');
  });

  it('rejects, at COMMIT, a DONE card whose outcome change was never inserted', async () => {
    const s = await scope();
    const cardId = uuidv7();
    await inTransaction(async () => {
      await schema.client.query(
        ...cardStatement(s, {
          id: cardId,
          status: 'DONE',
          outcomeChangeId: uuidv7(),
          effectiveCompletedAt: new Date(),
        }),
      );
      await schema.expectViolation('COMMIT', [], {
        code: FOREIGN_KEY_VIOLATION,
        constraint: OUTCOME_FK,
      });
    });
    expect(await scalar('SELECT count(*) FROM cards WHERE id = $1', [cardId])).toBe('0');
  });

  it('rejects the same DONE card in autocommit, when its own statement commits', async () => {
    const s = await scope();
    await schema.expectViolation(
      ...cardStatement(s, {
        status: 'DONE',
        outcomeChangeId: uuidv7(),
        effectiveCompletedAt: new Date(),
      }),
      { code: FOREIGN_KEY_VIOLATION, constraint: OUTCOME_FK },
    );
  });
});

describe('UserBoardPreference (ERD §2.3, §3.3 items 27-28, §5.1)', () => {
  const INSERT_PREFERENCE = `INSERT INTO user_board_preferences (user_id, board_id, sort_mode, updated_at)
    VALUES ($1, $2, $3, now())`;

  it('has the primary key (user_id, board_id)', async () => {
    const key = (await schema.constraints('user_board_preferences')).find(
      (constraint) => constraint.contype === 'p',
    );
    expect(key?.columns).toEqual(['user_id', 'board_id']);
  });

  it('accepts one preference per user and board and rejects a second for the same pair', async () => {
    const s = await scope();
    const otherUserId = await insertUser(schema.client);
    await schema.client.query(INSERT_PREFERENCE, [s.userId, s.boardId, 'AUTOMATIC']);
    await schema.client.query(INSERT_PREFERENCE, [otherUserId, s.boardId, 'MANUAL']);
    await schema.expectViolation(INSERT_PREFERENCE, [s.userId, s.boardId, 'MANUAL'], {
      code: UNIQUE_VIOLATION,
      constraint: 'user_board_preferences_pkey',
    });
  });

  it('rejects deleting a user or a board that has a preference', async () => {
    const s = await scope();
    // A user that only the preference references, so the constraint name is not ambiguous.
    const preferringUserId = await insertUser(schema.client);
    await schema.client.query(INSERT_PREFERENCE, [preferringUserId, s.boardId, 'AUTOMATIC']);
    await schema.expectViolation('DELETE FROM users WHERE id = $1', [preferringUserId], {
      code: RESTRICT_VIOLATION,
      constraint: 'user_board_preferences_user_id_fkey',
    });
    // A board with a preference and no card.
    await schema.expectViolation('DELETE FROM boards WHERE id = $1', [s.boardId], {
      code: RESTRICT_VIOLATION,
      constraint: 'user_board_preferences_board_id_fkey',
    });
  });
});

describe('Fixtures', () => {
  it('insertCard writes the card first and a CREATED change with sequence 1 second', async () => {
    const { cardId, changeId } = await insertCard(schema.client);
    const change = await schema.client.query(
      'SELECT card_id, sequence, change_type, finality FROM card_changes WHERE id = $1',
      [changeId],
    );
    expect(change.rows[0]).toEqual({
      card_id: cardId,
      sequence: '1',
      change_type: 'CREATED',
      finality: 'OPEN',
    });
  });

  it('insertCard gives each card of a board and status the next column_position', async () => {
    const first = await insertCard(schema.client);
    const boardId = await scalar('SELECT board_id FROM cards WHERE id = $1', [first.cardId]);
    if (boardId === undefined) throw new Error('the first card has no board');
    const second = await insertCard(schema.client, { boardId });
    expect(
      await scalar('SELECT column_position::text FROM cards WHERE id = $1', [second.cardId]),
    ).toBe('2');
  });
});
