// B1.5 card changes (ERD §2.3 CardChange and its Constraints list, §3.3 items 22 and 26, §5.1) on
// real PostgreSQL. Every check has one write PostgreSQL must reject (SQLSTATE plus constraint name)
// and one it must accept; each rejected statement breaks exactly one constraint, because PostgreSQL
// does not say which of two it reports. The catalog tests prove what a write cannot: the three
// card-subtree foreign keys are ON DELETE CASCADE, DEFERRABLE and INITIALLY DEFERRED and every other
// foreign key is RESTRICT. B1.6 added commentId and commentVersionId with their two foreign keys and
// two checks (ERD §2.3, §5.1); B1.8 added decisionId with its foreign key and check, so a
// RESOLUTION_APPLIED row here names a decision of a CLOSED case (ERD §2.3, §3.5 item 50). B10.8
// added attachmentId with its foreign key and index (ERD §2.3, §3.4 item 84); B11.1 added its check
// (set iff ATTACHMENT_ADDED or ATTACHMENT_REMOVED).
// Boards and cards are in cards.int-spec.ts.
import { uuidv7 } from '../../../src/common/ids/uuidv7';
import {
  insertAttachment,
  insertCard,
  insertCardChange,
  insertDisputeCase,
  insertDisputeDecision,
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

const ASTRAL = '\u{20000}';
const WINDOW = new Date('2026-10-15T10:00:00Z');

const INSERT_CHANGE = `INSERT INTO card_changes (id, card_id, sequence, change_type, actor_user_id,
    work_summary, reason, base_card_version, resulting_card_version, persisted_at,
    dispute_closes_at, anchor_verified, finality, finalized_at, superseded_by_change_id, decision_id,
    attachment_id)
  VALUES ($1, $2, $3, $4, $5, $6, $7, 0, 0, now(), $8, $9, $10, $11, $12, $13, $14)`;

interface Context {
  cardId: string;
  userId: string;
  next: () => number;
}

/** A card with its CREATED change (sequence 1); `next()` hands out the following sequences. */
async function context(): Promise<Context> {
  const userId = await insertUser(schema.client);
  const { cardId } = await insertCard(schema.client, { createdByUserId: userId });
  let sequence = 1;
  return { cardId, userId, next: () => (sequence += 1) };
}

interface ChangeRow {
  id?: string;
  cardId?: string;
  sequence?: number;
  changeType?: string;
  workSummary?: string | null;
  reason?: string | null;
  /** `undefined` is a window that closes later; `null` is no window. */
  disputeClosesAt?: Date | null;
  anchorVerified?: boolean;
  finality?: string;
  finalizedAt?: Date | null;
  supersededByChangeId?: string | null;
  /** Required exactly for `RESOLUTION_APPLIED`; see `decisionOf`. */
  decisionId?: string | null;
  /** The file an attachment change names; see `fileOf`. */
  attachmentId?: string | null;
}

/** A file on a card of its own, for a change that names one (ERD §2.3 `attachmentId`). */
async function fileOf(): Promise<string> {
  return (await insertAttachment(schema.client)).attachmentId;
}

/** A decision of a CLOSED case on the context's card, for a `RESOLUTION_APPLIED` row (ERD §2.3). */
async function decisionOf(c: Context): Promise<string> {
  const { caseId } = await insertDisputeCase(schema.client, {
    cardId: c.cardId,
    status: 'CLOSED',
    closedAt: new Date(),
  });
  return (await insertDisputeDecision(schema.client, { caseId })).decisionId;
}

/** A valid STARTED change unless the row says otherwise. */
function changeStatement(c: Context, row: ChangeRow = {}): Statement {
  return [
    INSERT_CHANGE,
    [
      row.id ?? uuidv7(),
      row.cardId ?? c.cardId,
      row.sequence ?? c.next(),
      row.changeType ?? 'STARTED',
      c.userId,
      row.workSummary ?? null,
      row.reason ?? null,
      row.disputeClosesAt === undefined ? WINDOW : row.disputeClosesAt,
      row.anchorVerified ?? false,
      row.finality ?? 'OPEN',
      row.finalizedAt ?? null,
      row.supersededByChangeId ?? null,
      row.decisionId ?? null,
      row.attachmentId ?? null,
    ],
  ];
}

describe('CardChange (cardId, sequence) is unique (ERD §2.3, Q-06)', () => {
  it('rejects a second change with the same sequence on one card', async () => {
    const c = await context();
    await schema.expectViolation(...changeStatement(c, { sequence: 1 }), {
      code: UNIQUE_VIOLATION,
      constraint: 'card_changes_card_id_sequence_key',
    });
  });

  it('accepts the same sequence on another card and the next sequence on the same card', async () => {
    const c = await context();
    await accepts(changeStatement(c, { sequence: 2 }));
    const other = await context();
    await accepts(changeStatement(other, { sequence: 2 }));
  });
});

describe('Resolution changes have no window and no finality (ERD §2.3 Constraints 1-2)', () => {
  it('rejects RESOLUTION_APPLIED with a disputeClosesAt, and another type without one', async () => {
    const c = await context();
    await schema.expectViolation(
      ...changeStatement(c, {
        changeType: 'RESOLUTION_APPLIED',
        finality: 'NOT_APPLICABLE',
        disputeClosesAt: WINDOW,
        decisionId: await decisionOf(c),
      }),
      { code: CHECK_VIOLATION, constraint: 'card_changes_resolution_iff_no_dispute_closes_at' },
    );
    await schema.expectViolation(...changeStatement(c, { disputeClosesAt: null }), {
      code: CHECK_VIOLATION,
      constraint: 'card_changes_resolution_iff_no_dispute_closes_at',
    });
  });

  it('accepts RESOLUTION_APPLIED without a window, and another type with one', async () => {
    const c = await context();
    await accepts(
      changeStatement(c, {
        changeType: 'RESOLUTION_APPLIED',
        finality: 'NOT_APPLICABLE',
        disputeClosesAt: null,
        decisionId: await decisionOf(c),
      }),
    );
    await accepts(changeStatement(c, { changeType: 'STARTED' }));
  });

  it('rejects RESOLUTION_APPLIED that is not NOT_APPLICABLE, and another type that is', async () => {
    const c = await context();
    await schema.expectViolation(
      ...changeStatement(c, {
        changeType: 'RESOLUTION_APPLIED',
        finality: 'OPEN',
        disputeClosesAt: null,
        decisionId: await decisionOf(c),
      }),
      { code: CHECK_VIOLATION, constraint: 'card_changes_resolution_iff_not_applicable' },
    );
    await schema.expectViolation(...changeStatement(c, { finality: 'NOT_APPLICABLE' }), {
      code: CHECK_VIOLATION,
      constraint: 'card_changes_resolution_iff_not_applicable',
    });
  });

  it('accepts every other finality on a window-bearing change', async () => {
    const c = await context();
    for (const finality of ['OPEN', 'UNDER_CASE', 'RESOLVED', 'SUPERSEDED']) {
      await accepts(changeStatement(c, { finality }));
    }
  });
});

describe('FINAL needs a verified anchor (ERD §2.3 Constraints 3)', () => {
  it('rejects FINAL with an unverified anchor', async () => {
    const c = await context();
    await schema.expectViolation(
      ...changeStatement(c, { finality: 'FINAL', anchorVerified: false }),
      { code: CHECK_VIOLATION, constraint: 'card_changes_final_requires_anchor_verified' },
    );
  });

  it('accepts FINAL with a verified anchor, and RESOLVED without one', async () => {
    const c = await context();
    await accepts(changeStatement(c, { finality: 'FINAL', anchorVerified: true }));
    await accepts(changeStatement(c, { finality: 'RESOLVED', anchorVerified: false }));
  });
});

describe.each([
  {
    column: 'workSummary',
    field: 'work_summary' as const,
    required: ['SUBMITTED', 'COMPLETED'],
    iff: 'card_changes_work_summary_iff_submitted_completed',
    nonblank: 'card_changes_work_summary_nonblank',
    maxLength: 'card_changes_work_summary_max_length',
  },
  {
    column: 'reason',
    field: 'reason' as const,
    required: ['REVISION_REQUESTED', 'CANCELLED'],
    iff: 'card_changes_reason_iff_revision_or_cancel',
    nonblank: 'card_changes_reason_nonblank',
    maxLength: 'card_changes_reason_max_length',
  },
])('CardChange.$column (ERD §2.3)', (rule) => {
  const row = (changeType: string, text: string | null): ChangeRow => ({
    changeType,
    ...(rule.field === 'work_summary' ? { workSummary: text } : { reason: text }),
  });

  it.each(rule.required)('rejects %s without the text', async (changeType) => {
    const c = await context();
    await schema.expectViolation(...changeStatement(c, row(changeType, null)), {
      code: CHECK_VIOLATION,
      constraint: rule.iff,
    });
  });

  it.each(rule.required)('accepts %s with the text', async (changeType) => {
    const c = await context();
    await accepts(changeStatement(c, row(changeType, 'Because of the review.')));
  });

  it('rejects the text on a change type that does not require it', async () => {
    const c = await context();
    for (const changeType of ['STARTED', 'CREATED', 'APPROVED', 'METADATA_EDITED']) {
      await schema.expectViolation(...changeStatement(c, row(changeType, 'Not allowed here.')), {
        code: CHECK_VIOLATION,
        constraint: rule.iff,
      });
    }
  });

  it('accepts a change type that does not require it, without the text', async () => {
    const c = await context();
    await accepts(changeStatement(c, row('APPROVED', null)));
  });

  // ERD §1.1 nonblank is btrim(col) <> '', and btrim removes spaces only: the application trims.
  it.each(['', ' ', '   '])('rejects blank text %j', async (text) => {
    const c = await context();
    await schema.expectViolation(...changeStatement(c, row(rule.required[0] ?? '', text)), {
      code: CHECK_VIOLATION,
      constraint: rule.nonblank,
    });
  });

  it('rejects 5,001 code points and accepts 5,000, ASCII or outside the BMP', async () => {
    const c = await context();
    const type = rule.required[0] ?? '';
    for (const unit of ['a', ASTRAL]) {
      await schema.expectViolation(...changeStatement(c, row(type, unit.repeat(5001))), {
        code: CHECK_VIOLATION,
        constraint: rule.maxLength,
      });
      await accepts(changeStatement(c, row(type, unit.repeat(5000))));
    }
  });
});

describe('attachmentId names the file of an attachment change (ERD §2.3, §3.4 item 84)', () => {
  it.each(['ATTACHMENT_ADDED', 'ATTACHMENT_REMOVED'])(
    'accepts %s that names a file',
    async (changeType) => {
      const c = await context();
      const attachmentId = await fileOf();
      await accepts(changeStatement(c, { changeType, attachmentId }));
      expect(
        await scalar(
          'SELECT attachment_id FROM card_changes WHERE card_id = $1 AND change_type = $2',
          [c.cardId, changeType],
        ),
      ).toBe(attachmentId);
    },
  );

  it('accepts a change of another type without a file', async () => {
    const c = await context();
    await accepts(changeStatement(c, { changeType: 'STARTED' }));
  });

  it.each(['ATTACHMENT_ADDED', 'ATTACHMENT_REMOVED'])(
    'rejects %s without a file (ERD §2.3 Constraints)',
    async (changeType) => {
      const c = await context();
      await schema.expectViolation(...changeStatement(c, { changeType }), {
        code: CHECK_VIOLATION,
        constraint: 'card_changes_attachment_id_iff_attachment_change',
      });
    },
  );

  it('rejects a change of another type that names a file', async () => {
    const c = await context();
    await schema.expectViolation(
      ...changeStatement(c, { changeType: 'STARTED', attachmentId: await fileOf() }),
      { code: CHECK_VIOLATION, constraint: 'card_changes_attachment_id_iff_attachment_change' },
    );
  });

  it('rejects, at COMMIT, a change that names a file that does not exist', async () => {
    const c = await context();
    await schema.expectViolation(
      ...changeStatement(c, { changeType: 'ATTACHMENT_ADDED', attachmentId: uuidv7() }),
      { code: FOREIGN_KEY_VIOLATION, constraint: 'card_changes_attachment_id_fkey' },
    );
  });
});

describe('Card subtree foreign keys (ERD §5.1, §3.3 items 22, 25, 26, 36, 37)', () => {
  const CASCADING = [
    ['card_changes', 'card_changes_card_id_fkey', 'cards'],
    ['card_changes', 'card_changes_superseded_by_change_id_fkey', 'card_changes'],
    ['cards', 'cards_outcome_change_id_fkey', 'card_changes'],
    // B1.6: CardChange to Comment and CommentVersion are subtree foreign keys too (ERD §5.1).
    ['card_changes', 'card_changes_comment_id_fkey', 'comments'],
    ['card_changes', 'card_changes_comment_version_id_fkey', 'comment_versions'],
    // B1.8: the decision a resolution change applied is a subtree foreign key too (ERD §5.1).
    ['card_changes', 'card_changes_decision_id_fkey', 'dispute_decisions'],
    // B10.8: the file an attachment change is about is a subtree foreign key too (ERD §5.1).
    ['card_changes', 'card_changes_attachment_id_fkey', 'attachments'],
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

  it('declares every other foreign key of the four tables as RESTRICT and not deferrable', async () => {
    const summary: string[] = [];
    for (const table of ['boards', 'cards', 'card_changes', 'user_board_preferences']) {
      for (const c of await schema.constraints(table)) {
        if (c.contype !== 'f') continue;
        if (CASCADING.some(([, name]) => name === c.name)) continue;
        summary.push(
          `${c.name} -> ${String(c.referencesTable)} ${String(c.deleteAction)} ${String(c.deferrable)}`,
        );
      }
    }
    expect(summary.sort()).toEqual([
      'boards_archived_by_user_id_fkey -> users r false',
      'boards_created_by_user_id_fkey -> users r false',
      'boards_workspace_id_fkey -> workspaces r false',
      'card_changes_actor_user_id_fkey -> users r false',
      'cards_assignee_user_id_fkey -> users r false',
      'cards_board_id_workspace_id_fkey -> boards r false',
      'cards_created_by_user_id_fkey -> users r false',
      'cards_reviewer_user_id_fkey -> users r false',
      'user_board_preferences_board_id_fkey -> boards r false',
      'user_board_preferences_user_id_fkey -> users r false',
    ]);
  });

  it('rejects, at COMMIT, a change for a card that does not exist, and accepts it once the card exists', async () => {
    const c = await context();
    await schema.expectViolation(...changeStatement(c, { cardId: uuidv7() }), {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'card_changes_card_id_fkey',
    });
    await accepts(changeStatement(c));
  });

  it('rejects, at COMMIT, a change superseded by a change that does not exist', async () => {
    const c = await context();
    await schema.expectViolation(...changeStatement(c, { supersededByChangeId: uuidv7() }), {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'card_changes_superseded_by_change_id_fkey',
    });
  });

  it('accepts a change superseded by an existing resolution change', async () => {
    const c = await context();
    const resolution = await accepts(
      changeStatement(c, {
        changeType: 'RESOLUTION_APPLIED',
        finality: 'NOT_APPLICABLE',
        disputeClosesAt: null,
        decisionId: await decisionOf(c),
      }),
    );
    await accepts(
      changeStatement(c, {
        finality: 'SUPERSEDED',
        supersededByChangeId: resolution,
      }),
    );
  });

  it('deletes a card together with its changes, whichever way they reference each other', async () => {
    const c = await context();
    const resolution = await accepts(
      changeStatement(c, {
        changeType: 'RESOLUTION_APPLIED',
        finality: 'NOT_APPLICABLE',
        disputeClosesAt: null,
        decisionId: await decisionOf(c),
      }),
    );
    await accepts(changeStatement(c, { finality: 'SUPERSEDED', supersededByChangeId: resolution }));
    expect(await scalar('SELECT count(*) FROM card_changes WHERE card_id = $1', [c.cardId])).toBe(
      '3',
    );
    await schema.client.query('DELETE FROM cards WHERE id = $1', [c.cardId]);
    expect(await scalar('SELECT count(*) FROM card_changes', [])).toBe('0');
    expect(await scalar('SELECT count(*) FROM cards', [])).toBe('0');
  });

  it('rejects deleting a user who is the actor of a change (RESTRICT)', async () => {
    const actorUserId = await insertUser(schema.client);
    await insertCardChange(schema.client, { actorUserId });
    await schema.expectViolation('DELETE FROM users WHERE id = $1', [actorUserId], {
      code: RESTRICT_VIOLATION,
      constraint: 'card_changes_actor_user_id_fkey',
    });
  });
});

describe('Shape of card_changes (ERD §2.3, §2.8)', () => {
  it('has the columns of ERD §2.3 up to B10.8, attachmentId included', async () => {
    const names = (await schema.columns('card_changes')).map((column) => column.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'id',
        'card_id',
        'sequence',
        'change_type',
        'actor_user_id',
        'from_status',
        'to_status',
        'work_summary',
        'reason',
        'base_card_version',
        'resulting_card_version',
        'persisted_at',
        'dispute_closes_at',
        'anchor_verified',
        'finality',
        'finalized_at',
        'superseded_by_change_id',
        'created_at',
        'comment_id',
        'comment_version_id',
        'decision_id',
        'attachment_id',
      ]),
    );
    expect(names).toHaveLength(22);
  });

  it('has exactly the thirteen card_changes checks of ERD §2.3 (nine of B1.5, two comment checks of B1.6, decisionId of B1.8, attachmentId of B11.1)', async () => {
    const checks = (await schema.constraints('card_changes'))
      .filter((constraint) => constraint.contype === 'c')
      .map((constraint) => constraint.name);
    expect(checks).toEqual([
      'card_changes_attachment_id_iff_attachment_change',
      'card_changes_comment_id_required_for_comment_changes',
      'card_changes_comment_version_id_required_for_edit',
      'card_changes_decision_id_iff_resolution_applied',
      'card_changes_final_requires_anchor_verified',
      'card_changes_reason_iff_revision_or_cancel',
      'card_changes_reason_max_length',
      'card_changes_reason_nonblank',
      'card_changes_resolution_iff_no_dispute_closes_at',
      'card_changes_resolution_iff_not_applicable',
      'card_changes_work_summary_iff_submitted_completed',
      'card_changes_work_summary_max_length',
      'card_changes_work_summary_nonblank',
    ]);
  });

  it('defaults anchorVerified to false and takes the other columns as given', async () => {
    const { changeId } = await insertCard(schema.client);
    expect(
      await scalar('SELECT anchor_verified::text FROM card_changes WHERE id = $1', [changeId]),
    ).toBe('false');
    const column = (await schema.columns('card_changes')).find((c) => c.name === 'anchor_verified');
    expect(column).toMatchObject({ nullable: false, default: 'false' });
  });

  it('lists the enum values of ERD §2.8 in order', async () => {
    expect(await schema.enumValues('card_change_type')).toEqual([
      'CREATED',
      'STARTED',
      'SUBMITTED',
      'COMPLETED',
      'REVIEW_STARTED',
      'REVISION_REQUESTED',
      'APPROVED',
      'CANCELLED',
      'METADATA_EDITED',
      'ASSIGNMENT_REPLACED',
      'ATTACHMENT_ADDED',
      'ATTACHMENT_REMOVED',
      'COMMENT_EDITED',
      'COMMENT_DELETED',
      'DELETION_REQUESTED',
      'RESOLUTION_APPLIED',
    ]);
    expect(await schema.enumValues('change_finality')).toEqual([
      'OPEN',
      'UNDER_CASE',
      'FINAL',
      'RESOLVED',
      'SUPERSEDED',
      'NOT_APPLICABLE',
    ]);
  });
});
