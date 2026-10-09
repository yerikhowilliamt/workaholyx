// B1.8 disputes, first half (ERD §2.5 DisputeCase, DisputeHandlerEvent, DisputeObjection,
// DisputeEvidence, §2.3 CardAssignmentChange.duringCaseId, §3.5 items 38-45 and 51, §5.2 partial
// unique, §2.8 enums) on real PostgreSQL. Each rejected statement breaks exactly one constraint and is
// checked by SQLSTATE and constraint name, because PostgreSQL does not say which of two it reports;
// each is paired with a write it accepts. Decisions, outcomes, CardChange.decisionId and the catalog of
// the fourteen deferrable foreign keys are in dispute-decisions.int-spec.ts. Three rules are command
// rules, not constraints, and the tests below state that they are accepted: MANUAL_OBJECTION on a
// comment change, evidence of another card (ERD §2.5, §5.3), and the "NULL for ..." notes on the user
// columns of DisputeHandlerEvent (only checks the ERD states exist).
import { uuidv7 } from '../../../src/common/ids/uuidv7';
import {
  insertAttachment,
  insertCard,
  insertCardChange,
  insertComment,
  insertCommentChange,
  insertCommentVersion,
  insertDisputeCase,
  insertDisputeEvidence,
  insertDisputeObjection,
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

async function accepts([sql, params]: Statement): Promise<void> {
  const result = await schema.client.query(sql, params);
  expect(result.rowCount).toBe(1);
}

async function scalar(sql: string, params: unknown[]): Promise<string | undefined> {
  const result = await schema.client.query<Record<string, string>>(sql, params);
  const row = result.rows[0];
  return row === undefined ? undefined : Object.values(row)[0];
}

/** Runs `body` in a transaction; the body COMMITs, or the helper rolls back on a throw. */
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

const checkNames = async (table: string): Promise<string[]> =>
  (await schema.constraints(table)).filter((c) => c.contype === 'c').map((c) => c.name);

// ---------------------------------------------------------------------------------------------
// DisputeCase
// ---------------------------------------------------------------------------------------------

const INSERT_CASE = `INSERT INTO dispute_cases (id, card_id, origin, status, closed_at)
  VALUES ($1, $2, 'MANUAL', $3, $4)`;

function caseStatement(cardId: string, status = 'OPEN', closedAt?: Date | null): Statement {
  const closed = closedAt === undefined ? (status === 'CLOSED' ? new Date() : null) : closedAt;
  return [INSERT_CASE, [uuidv7(), cardId, status, closed]];
}

describe('At most one OPEN case per card (ERD §5.2, §3.5 item 38, FR-36)', () => {
  it('rejects a second OPEN case on one card', async () => {
    const { cardId } = await insertDisputeCase(schema.client);
    await schema.expectViolation(...caseStatement(cardId), {
      code: UNIQUE_VIOLATION,
      constraint: 'dispute_cases_card_id_open_key',
    });
    expect(await scalar('SELECT count(*) FROM dispute_cases WHERE card_id = $1', [cardId])).toBe(
      '1',
    );
  });

  it('accepts a CLOSED case beside the OPEN one, and any number of CLOSED cases', async () => {
    const { cardId } = await insertDisputeCase(schema.client);
    await accepts(caseStatement(cardId, 'CLOSED'));
    await accepts(caseStatement(cardId, 'CLOSED'));
    expect(await scalar('SELECT count(*) FROM dispute_cases WHERE card_id = $1', [cardId])).toBe(
      '3',
    );
  });

  it('accepts an OPEN case on another card', async () => {
    await insertDisputeCase(schema.client);
    const other = await insertCard(schema.client);
    await accepts(caseStatement(other.cardId));
  });

  it('accepts a new OPEN case once the first one is CLOSED', async () => {
    const first = await insertDisputeCase(schema.client);
    await schema.client.query(
      "UPDATE dispute_cases SET status = 'CLOSED', closed_at = now() WHERE id = $1",
      [first.caseId],
    );
    await accepts(caseStatement(first.cardId));
  });

  it('rejects reopening a CLOSED case while another case is OPEN', async () => {
    const closed = await insertDisputeCase(schema.client, {
      status: 'CLOSED',
      closedAt: new Date(),
    });
    await insertDisputeCase(schema.client, { cardId: closed.cardId });
    await schema.expectViolation(
      "UPDATE dispute_cases SET status = 'OPEN', closed_at = NULL WHERE id = $1",
      [closed.caseId],
      { code: UNIQUE_VIOLATION, constraint: 'dispute_cases_card_id_open_key' },
    );
  });

  it('is a unique partial index on card_id with the predicate status = OPEN', async () => {
    const index = (await schema.indexes('dispute_cases')).find(
      (i) => i.name === 'dispute_cases_card_id_open_key',
    );
    expect(index).toMatchObject({ unique: true, primary: false, keys: ['card_id'] });
    expect(index?.predicate).toMatch(/status = 'OPEN'/);
  });
});

describe('DisputeCase.closedAt is set iff the status is CLOSED (ERD §2.5)', () => {
  it('rejects CLOSED without closedAt', async () => {
    const { cardId } = await insertCard(schema.client);
    await schema.expectViolation(...caseStatement(cardId, 'CLOSED', null), {
      code: CHECK_VIOLATION,
      constraint: 'dispute_cases_closed_at_iff_closed',
    });
  });

  it('rejects OPEN with closedAt', async () => {
    const { cardId } = await insertCard(schema.client);
    await schema.expectViolation(...caseStatement(cardId, 'OPEN', new Date()), {
      code: CHECK_VIOLATION,
      constraint: 'dispute_cases_closed_at_iff_closed',
    });
  });

  it('accepts OPEN without closedAt and CLOSED with it', async () => {
    const { cardId } = await insertCard(schema.client);
    await accepts(caseStatement(cardId, 'OPEN'));
    await accepts(caseStatement(cardId, 'CLOSED'));
  });

  it('rejects clearing closedAt on a CLOSED case', async () => {
    const closed = await insertDisputeCase(schema.client, {
      status: 'CLOSED',
      closedAt: new Date(),
    });
    await schema.expectViolation(
      'UPDATE dispute_cases SET closed_at = NULL WHERE id = $1',
      [closed.caseId],
      { code: CHECK_VIOLATION, constraint: 'dispute_cases_closed_at_iff_closed' },
    );
  });
});

describe('DisputeCase foreign keys (ERD §3.5 item 38, §3.7 item 74)', () => {
  it('rejects, at COMMIT, a case for a card that does not exist', async () => {
    await schema.expectViolation(...caseStatement(uuidv7()), {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'dispute_cases_card_id_fkey',
    });
  });

  it('rejects a handler that is not a user, and accepts a user as handler and no handler', async () => {
    const { cardId } = await insertCard(schema.client);
    await schema.expectViolation(
      `INSERT INTO dispute_cases (id, card_id, origin, status, handler_user_id)
       VALUES ($1, $2, 'MANUAL', 'OPEN', $3)`,
      [uuidv7(), cardId, uuidv7()],
      { code: FOREIGN_KEY_VIOLATION, constraint: 'dispute_cases_handler_user_id_fkey' },
    );
    const handlerUserId = await insertUser(schema.client);
    const claimed = await insertDisputeCase(schema.client, { handlerUserId });
    expect(
      await scalar('SELECT handler_user_id FROM dispute_cases WHERE id = $1', [claimed.caseId]),
    ).toBe(handlerUserId);
    await insertDisputeCase(schema.client);
  });
});

// ---------------------------------------------------------------------------------------------
// DisputeHandlerEvent
// ---------------------------------------------------------------------------------------------

const INSERT_EVENT = `INSERT INTO dispute_handler_events (id, case_id, event_type, from_user_id,
    to_user_id, actor_user_id, release_reason, occurred_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, now())`;

interface EventRow {
  fromUserId?: string | null;
  toUserId?: string | null;
  actorUserId?: string | null;
  releaseReason?: string | null;
}

function eventStatement(caseId: string, eventType: string, row: EventRow = {}): Statement {
  return [
    INSERT_EVENT,
    [
      uuidv7(),
      caseId,
      eventType,
      row.fromUserId ?? null,
      row.toUserId ?? null,
      row.actorUserId ?? null,
      row.releaseReason ?? null,
    ],
  ];
}

describe('DisputeHandlerEvent.releaseReason is required iff RELEASED (ERD §2.5)', () => {
  it('rejects RELEASED without a reason', async () => {
    const { caseId } = await insertDisputeCase(schema.client);
    await schema.expectViolation(...eventStatement(caseId, 'RELEASED'), {
      code: CHECK_VIOLATION,
      constraint: 'dispute_handler_events_release_reason_iff_released',
    });
  });

  it.each(['CLAIMED', 'TRANSFERRED'])('rejects %s with a reason', async (eventType) => {
    const { caseId } = await insertDisputeCase(schema.client);
    await schema.expectViolation(
      ...eventStatement(caseId, eventType, { releaseReason: 'HANDLER_LEFT' }),
      { code: CHECK_VIOLATION, constraint: 'dispute_handler_events_release_reason_iff_released' },
    );
  });

  it.each(['HANDLER_LEFT', 'HANDLER_REMOVED', 'HANDLER_DEACTIVATED'])(
    'accepts RELEASED with the reason %s',
    async (releaseReason) => {
      const { caseId } = await insertDisputeCase(schema.client);
      await accepts(eventStatement(caseId, 'RELEASED', { releaseReason }));
      expect(
        await scalar('SELECT release_reason::text FROM dispute_handler_events WHERE case_id = $1', [
          caseId,
        ]),
      ).toBe(releaseReason);
    },
  );

  it.each(['CLAIMED', 'TRANSFERRED'])('accepts %s without a reason', async (eventType) => {
    const { caseId } = await insertDisputeCase(schema.client);
    await accepts(eventStatement(caseId, eventType));
  });

  it('does not check the user columns: they are usage notes, not constraints (only checks the ERD states exist)', async () => {
    const { caseId } = await insertDisputeCase(schema.client);
    const a = await insertUser(schema.client);
    const b = await insertUser(schema.client);
    // "NULL for CLAIMED" on fromUserId, "NULL for RELEASED" on toUserId, a null actor for a system release.
    await accepts(eventStatement(caseId, 'CLAIMED', { fromUserId: a, toUserId: b }));
    await accepts(
      eventStatement(caseId, 'RELEASED', {
        fromUserId: a,
        toUserId: b,
        actorUserId: null,
        releaseReason: 'HANDLER_REMOVED',
      }),
    );
    await accepts(eventStatement(caseId, 'TRANSFERRED'));
    expect(await checkNames('dispute_handler_events')).toEqual([
      'dispute_handler_events_release_reason_iff_released',
    ]);
  });

  it('rejects, at COMMIT, an event for a case that does not exist', async () => {
    await schema.expectViolation(...eventStatement(uuidv7(), 'CLAIMED'), {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'dispute_handler_events_case_id_fkey',
    });
  });
});

// ---------------------------------------------------------------------------------------------
// DisputeObjection
// ---------------------------------------------------------------------------------------------

const INSERT_OBJECTION = `INSERT INTO dispute_objections (id, case_id, kind, target_change_id,
    submitted_by_user_id, registered_at, reason, expected_outcome, proposed_command,
    observed_context_ref, status)
  VALUES ($1, $2, $3, $4, $5, now(), $6, $7, $8::jsonb, $9, 'ACCEPTED')`;

interface ObjectionBase {
  caseId: string;
  targetChangeId: string;
  userId: string;
}

/** An OPEN case with an objection target and a user; the rows are built with `objectionStatement`. */
async function objectionBase(): Promise<ObjectionBase> {
  const { caseId, cardId } = await insertDisputeCase(schema.client);
  const targetChangeId = await insertCardChange(schema.client, { cardId, changeType: 'STARTED' });
  const userId = await insertUser(schema.client);
  return { caseId, targetChangeId, userId };
}

interface ObjectionRow {
  kind: 'MANUAL_OBJECTION' | 'CONFLICT_PROPOSAL';
  reason?: string | null;
  expectedOutcome?: string | null;
  proposedCommand?: string | null;
  observedContextRef?: string | null;
}

/** Every optional column is NULL unless the row gives it. */
function objectionStatement(base: ObjectionBase, row: ObjectionRow): Statement {
  return [
    INSERT_OBJECTION,
    [
      uuidv7(),
      base.caseId,
      row.kind,
      base.targetChangeId,
      base.userId,
      row.reason ?? null,
      row.expectedOutcome ?? null,
      row.proposedCommand ?? null,
      row.observedContextRef ?? null,
    ],
  ];
}

const MANUAL_FIELDS = { reason: 'It was wrong.', expectedOutcome: 'Undo it.' };
const CONFLICT_FIELDS = { proposedCommand: '{"type":"EDIT"}', observedContextRef: 'ref-1' };

describe('MANUAL_OBJECTION carries its reason and expected outcome (ERD §2.5 Constraints)', () => {
  it.each([
    ['no reason', { expectedOutcome: 'Undo it.' }],
    ['no expected outcome', { reason: 'It was wrong.' }],
    ['neither', {}],
  ])('rejects a manual objection with %s', async (_label, fields) => {
    const base = await objectionBase();
    await schema.expectViolation(
      ...objectionStatement(base, { kind: 'MANUAL_OBJECTION', ...fields }),
      { code: CHECK_VIOLATION, constraint: 'dispute_objections_manual_fields_required' },
    );
  });

  it('accepts a manual objection with both fields and no conflict fields', async () => {
    const base = await objectionBase();
    await accepts(objectionStatement(base, { kind: 'MANUAL_OBJECTION', ...MANUAL_FIELDS }));
  });
});

describe('CONFLICT_PROPOSAL carries its command and observed context (ERD §2.5 Constraints)', () => {
  it.each([
    ['no proposed command', { observedContextRef: 'ref-1' }],
    ['no observed context', { proposedCommand: '{"type":"EDIT"}' }],
    ['neither', {}],
  ])('rejects a conflict proposal with %s', async (_label, fields) => {
    const base = await objectionBase();
    await schema.expectViolation(
      ...objectionStatement(base, { kind: 'CONFLICT_PROPOSAL', ...fields }),
      { code: CHECK_VIOLATION, constraint: 'dispute_objections_conflict_fields_required' },
    );
  });

  it('accepts a conflict proposal with both fields and no reason or expected outcome', async () => {
    const base = await objectionBase();
    await accepts(objectionStatement(base, { kind: 'CONFLICT_PROPOSAL', ...CONFLICT_FIELDS }));
  });

  it('does not forbid the other kind fields: "required for" is not "iff"', async () => {
    const base = await objectionBase();
    await accepts(
      objectionStatement(base, {
        kind: 'CONFLICT_PROPOSAL',
        ...CONFLICT_FIELDS,
        ...MANUAL_FIELDS,
      }),
    );
    await accepts(
      objectionStatement(base, { kind: 'MANUAL_OBJECTION', ...MANUAL_FIELDS, ...CONFLICT_FIELDS }),
    );
  });
});

describe.each([
  {
    field: 'reason' as const,
    nonblank: 'dispute_objections_reason_nonblank',
    maxLength: 'dispute_objections_reason_max_length',
  },
  {
    field: 'expectedOutcome' as const,
    nonblank: 'dispute_objections_expected_outcome_nonblank',
    maxLength: 'dispute_objections_expected_outcome_max_length',
  },
])('DisputeObjection.$field text (ERD §2.5, §1.1)', (rule) => {
  const manual = (text: string): ObjectionRow => ({
    kind: 'MANUAL_OBJECTION',
    ...MANUAL_FIELDS,
    [rule.field]: text,
  });

  // ERD §1.1 nonblank is btrim(col) <> '', and btrim removes spaces only: the application trims.
  it.each(['', ' ', '   '])('rejects blank text %j', async (text) => {
    const base = await objectionBase();
    await schema.expectViolation(...objectionStatement(base, manual(text)), {
      code: CHECK_VIOLATION,
      constraint: rule.nonblank,
    });
  });

  it('rejects 5,001 code points and accepts 5,000, ASCII or outside the BMP', async () => {
    const base = await objectionBase();
    for (const unit of ['a', ASTRAL]) {
      await schema.expectViolation(...objectionStatement(base, manual(unit.repeat(5001))), {
        code: CHECK_VIOLATION,
        constraint: rule.maxLength,
      });
      await accepts(objectionStatement(base, manual(unit.repeat(5000))));
    }
  });

  it('lets a conflict proposal leave the text NULL', async () => {
    const base = await objectionBase();
    await accepts(objectionStatement(base, { kind: 'CONFLICT_PROPOSAL', ...CONFLICT_FIELDS }));
  });
});

describe('Objection rules that are command rules, not constraints (ERD §2.5)', () => {
  it('accepts a MANUAL_OBJECTION whose target is a comment change (AC-40 is a command rule)', async () => {
    const { cardId } = await insertCard(schema.client);
    const { caseId } = await insertDisputeCase(schema.client, { cardId });
    const { commentId } = await insertComment(schema.client, { cardId });
    const versionId = await insertCommentVersion(schema.client, { commentId });
    const targetChangeId = await insertCommentChange(schema.client, {
      cardId,
      commentId,
      commentVersionId: versionId,
    });
    const userId = await insertUser(schema.client);
    await accepts(
      objectionStatement(
        { caseId, targetChangeId, userId },
        { kind: 'MANUAL_OBJECTION', ...MANUAL_FIELDS },
      ),
    );
  });

  it('accepts two objections for one matter in one case', async () => {
    const base = await objectionBase();
    await accepts(objectionStatement(base, { kind: 'MANUAL_OBJECTION', ...MANUAL_FIELDS }));
    await accepts(objectionStatement(base, { kind: 'CONFLICT_PROPOSAL', ...CONFLICT_FIELDS }));
  });

  it('has exactly the six checks of ERD §2.5 on dispute_objections', async () => {
    expect(await checkNames('dispute_objections')).toEqual([
      'dispute_objections_conflict_fields_required',
      'dispute_objections_expected_outcome_max_length',
      'dispute_objections_expected_outcome_nonblank',
      'dispute_objections_manual_fields_required',
      'dispute_objections_reason_max_length',
      'dispute_objections_reason_nonblank',
    ]);
  });
});

describe('DisputeObjection foreign keys (ERD §3.5 items 40-41, §3.7 item 78)', () => {
  it('rejects, at COMMIT, an objection for a case, a target change or a submitter that does not exist', async () => {
    const base = await objectionBase();
    const row: ObjectionRow = { kind: 'MANUAL_OBJECTION', ...MANUAL_FIELDS };
    await schema.expectViolation(...objectionStatement({ ...base, caseId: uuidv7() }, row), {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'dispute_objections_case_id_fkey',
    });
    await schema.expectViolation(
      ...objectionStatement({ ...base, targetChangeId: uuidv7() }, row),
      {
        code: FOREIGN_KEY_VIOLATION,
        constraint: 'dispute_objections_target_change_id_fkey',
      },
    );
    await schema.expectViolation(...objectionStatement({ ...base, userId: uuidv7() }, row), {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'dispute_objections_submitted_by_user_id_fkey',
    });
  });
});

// ---------------------------------------------------------------------------------------------
// DisputeEvidence
// ---------------------------------------------------------------------------------------------

const INSERT_EVIDENCE = `INSERT INTO dispute_evidence (id, objection_id, comment_version_id,
    attachment_id, card_change_id)
  VALUES ($1, $2, $3, $4, $5)`;

interface EvidenceBase {
  objectionId: string;
  commentVersionId: string;
  attachmentId: string;
  cardChangeId: string;
}

/** An objection with one item of each kind, all on the objection's own card. */
async function evidenceBase(): Promise<EvidenceBase> {
  const { cardId } = await insertCard(schema.client);
  const { caseId } = await insertDisputeCase(schema.client, { cardId });
  const { objectionId, targetChangeId } = await insertDisputeObjection(schema.client, { caseId });
  const { versionId } = await insertComment(schema.client, { cardId });
  const { attachmentId } = await insertAttachment(schema.client, { cardId });
  return { objectionId, commentVersionId: versionId, attachmentId, cardChangeId: targetChangeId };
}

type Source = 'commentVersionId' | 'attachmentId' | 'cardChangeId';

function evidenceStatement(e: EvidenceBase, sources: Source[]): Statement {
  const pick = (key: Source): string | null => (sources.includes(key) ? e[key] : null);
  return [
    INSERT_EVIDENCE,
    [uuidv7(), e.objectionId, pick('commentVersionId'), pick('attachmentId'), pick('cardChangeId')],
  ];
}

describe('DisputeEvidence cites exactly one item (ERD §2.5)', () => {
  it.each<Source>(['commentVersionId', 'attachmentId', 'cardChangeId'])(
    'accepts evidence that cites only %s',
    async (source) => {
      const e = await evidenceBase();
      await accepts(evidenceStatement(e, [source]));
    },
  );

  it.each<[string, Source[]]>([
    ['a comment version and an attachment', ['commentVersionId', 'attachmentId']],
    ['a comment version and a change', ['commentVersionId', 'cardChangeId']],
    ['an attachment and a change', ['attachmentId', 'cardChangeId']],
    ['all three', ['commentVersionId', 'attachmentId', 'cardChangeId']],
    ['nothing', []],
  ])('rejects evidence that cites %s', async (_label, sources) => {
    const e = await evidenceBase();
    await schema.expectViolation(...evidenceStatement(e, sources), {
      code: CHECK_VIOLATION,
      constraint: 'dispute_evidence_exactly_one_source',
    });
    expect(await scalar('SELECT count(*) FROM dispute_evidence', [])).toBe('0');
  });

  it('rejects an update that leaves the row with two items', async () => {
    const e = await evidenceBase();
    const id = await insertDisputeEvidence(schema.client, {
      objectionId: e.objectionId,
      cardChangeId: e.cardChangeId,
    });
    await schema.expectViolation(
      'UPDATE dispute_evidence SET attachment_id = $2 WHERE id = $1',
      [id, e.attachmentId],
      { code: CHECK_VIOLATION, constraint: 'dispute_evidence_exactly_one_source' },
    );
  });

  it('accepts several evidence rows for one objection', async () => {
    const e = await evidenceBase();
    await accepts(evidenceStatement(e, ['commentVersionId']));
    await accepts(evidenceStatement(e, ['attachmentId']));
    await accepts(evidenceStatement(e, ['cardChangeId']));
    expect(
      await scalar('SELECT count(*) FROM dispute_evidence WHERE objection_id = $1', [
        e.objectionId,
      ]),
    ).toBe('3');
  });

  it('does not check that the item belongs to the objection card: a command rule (ERD §2.5, §5.3)', async () => {
    const e = await evidenceBase();
    const elsewhere = await insertCard(schema.client);
    await accepts([INSERT_EVIDENCE, [uuidv7(), e.objectionId, null, null, elsewhere.changeId]]);
    const foreignAttachment = await insertAttachment(schema.client);
    await accepts([
      INSERT_EVIDENCE,
      [uuidv7(), e.objectionId, null, foreignAttachment.attachmentId, null],
    ]);
  });

  it('has exactly one check on dispute_evidence', async () => {
    expect(await checkNames('dispute_evidence')).toEqual(['dispute_evidence_exactly_one_source']);
  });

  it('rejects, at COMMIT, an item or an objection that does not exist', async () => {
    const e = await evidenceBase();
    await schema.expectViolation(
      INSERT_EVIDENCE,
      [uuidv7(), uuidv7(), null, null, e.cardChangeId],
      {
        code: FOREIGN_KEY_VIOLATION,
        constraint: 'dispute_evidence_objection_id_fkey',
      },
    );
    await schema.expectViolation(INSERT_EVIDENCE, [uuidv7(), e.objectionId, uuidv7(), null, null], {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'dispute_evidence_comment_version_id_fkey',
    });
    await schema.expectViolation(INSERT_EVIDENCE, [uuidv7(), e.objectionId, null, uuidv7(), null], {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'dispute_evidence_attachment_id_fkey',
    });
    await schema.expectViolation(INSERT_EVIDENCE, [uuidv7(), e.objectionId, null, null, uuidv7()], {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'dispute_evidence_card_change_id_fkey',
    });
  });
});

// ---------------------------------------------------------------------------------------------
// CardAssignmentChange.duringCaseId
// ---------------------------------------------------------------------------------------------

const INSERT_ASSIGNMENT = `INSERT INTO card_assignment_changes (change_id, role, new_user_id, reason,
    during_case_id)
  VALUES ($1, $2, $3, 'MEMBER_LEFT', $4)`;

describe('CardAssignmentChange.duringCaseId (ERD §2.3, §3.5 item 51)', () => {
  it('accepts a repair made during a case, and a change that belongs to no case', async () => {
    const { caseId, cardId } = await insertDisputeCase(schema.client);
    const changeId = await insertCardChange(schema.client, {
      cardId,
      changeType: 'ASSIGNMENT_REPLACED',
    });
    const newUserId = await insertUser(schema.client);
    await accepts([INSERT_ASSIGNMENT, [changeId, 'ASSIGNEE', newUserId, caseId]]);
    await accepts([INSERT_ASSIGNMENT, [changeId, 'REVIEWER', newUserId, null]]);
    expect(
      await scalar(
        'SELECT during_case_id FROM card_assignment_changes WHERE change_id = $1 AND role = $2',
        [changeId, 'ASSIGNEE'],
      ),
    ).toBe(caseId);
  });

  it('is nullable and not unique: two rows can name one case', async () => {
    const columns = await schema.columns('card_assignment_changes');
    expect(columns.find((c) => c.name === 'during_case_id')).toMatchObject({
      type: 'uuid',
      nullable: true,
    });
    const { caseId, cardId } = await insertDisputeCase(schema.client);
    const first = await insertCardChange(schema.client, {
      cardId,
      changeType: 'ASSIGNMENT_REPLACED',
    });
    const second = await insertCardChange(schema.client, {
      cardId,
      changeType: 'ASSIGNMENT_REPLACED',
    });
    const newUserId = await insertUser(schema.client);
    await accepts([INSERT_ASSIGNMENT, [first, 'ASSIGNEE', newUserId, caseId]]);
    await accepts([INSERT_ASSIGNMENT, [second, 'ASSIGNEE', newUserId, caseId]]);
    const indexes = await schema.indexes('card_assignment_changes');
    expect(indexes.filter((i) => i.unique && i.keys.includes('during_case_id'))).toEqual([]);
  });

  it('rejects, at COMMIT, a case that does not exist', async () => {
    const { cardId } = await insertCard(schema.client);
    const changeId = await insertCardChange(schema.client, {
      cardId,
      changeType: 'ASSIGNMENT_REPLACED',
    });
    const newUserId = await insertUser(schema.client);
    await schema.expectViolation(INSERT_ASSIGNMENT, [changeId, 'ASSIGNEE', newUserId, uuidv7()], {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'card_assignment_changes_during_case_id_fkey',
    });
  });

  it('accepts the row before its case in one transaction, and rejects it at COMMIT when the case never comes', async () => {
    const { cardId } = await insertCard(schema.client);
    const changeId = await insertCardChange(schema.client, {
      cardId,
      changeType: 'ASSIGNMENT_REPLACED',
    });
    const newUserId = await insertUser(schema.client);
    const caseId = uuidv7();
    await inTransaction(async () => {
      await schema.client.query(INSERT_ASSIGNMENT, [changeId, 'ASSIGNEE', newUserId, caseId]);
      await insertDisputeCase(schema.client, { id: caseId, cardId });
      await schema.client.query('COMMIT');
    });
    expect(
      await scalar('SELECT count(*) FROM card_assignment_changes WHERE during_case_id = $1', [
        caseId,
      ]),
    ).toBe('1');

    await inTransaction(async () => {
      await schema.client.query(INSERT_ASSIGNMENT, [changeId, 'REVIEWER', newUserId, uuidv7()]);
      await schema.expectViolation('COMMIT', [], {
        code: FOREIGN_KEY_VIOLATION,
        constraint: 'card_assignment_changes_during_case_id_fkey',
      });
    });
    expect(
      await scalar('SELECT count(*) FROM card_assignment_changes WHERE change_id = $1', [changeId]),
    ).toBe('1');
  });
});

// ---------------------------------------------------------------------------------------------
// Enums, columns and user foreign keys
// ---------------------------------------------------------------------------------------------

describe('Enums and columns of the dispute tables (ERD §2.5, §2.8)', () => {
  it('declares the enum values in the ERD order', async () => {
    expect(await schema.enumValues('dispute_origin')).toEqual(['AUTOMATIC_CONFLICT', 'MANUAL']);
    expect(await schema.enumValues('dispute_case_status')).toEqual(['OPEN', 'CLOSED']);
    expect(await schema.enumValues('handler_event_type')).toEqual([
      'CLAIMED',
      'TRANSFERRED',
      'RELEASED',
    ]);
    expect(await schema.enumValues('handler_release_reason')).toEqual([
      'HANDLER_LEFT',
      'HANDLER_REMOVED',
      'HANDLER_DEACTIVATED',
    ]);
    expect(await schema.enumValues('objection_kind')).toEqual([
      'CONFLICT_PROPOSAL',
      'MANUAL_OBJECTION',
    ]);
    expect(await schema.enumValues('objection_status')).toEqual(['ACCEPTED', 'RESOLVED']);
    expect(await schema.enumValues('objection_outcome')).toEqual([
      'PRESERVE_SAVED',
      'SELECT_PROPOSAL',
      'GRANT_CORRECTION',
    ]);
  });

  it('rejects a value that is not an enum value', async () => {
    const { cardId } = await insertCard(schema.client);
    await expect(
      schema.client.query(INSERT_CASE, [uuidv7(), cardId, 'PENDING', null]),
    ).rejects.toThrow(/invalid input value for enum dispute_case_status/);
  });

  it('has the columns of dispute_cases with their types, nullability and defaults', async () => {
    const columns = await schema.columns('dispute_cases');
    const shape = Object.fromEntries(columns.map((c) => [c.name, [c.type, c.nullable]]));
    expect(shape).toEqual({
      id: ['uuid', false],
      card_id: ['uuid', false],
      origin: ['dispute_origin', false],
      status: ['dispute_case_status', false],
      handler_user_id: ['uuid', true],
      case_revision: ['bigint', false],
      closed_at: ['timestamp with time zone', true],
      created_at: ['timestamp with time zone', false],
    });
    expect(columns.find((c) => c.name === 'case_revision')?.default).toBe('0');
  });

  it('has the columns of dispute_handler_events', async () => {
    const shape = Object.fromEntries(
      (await schema.columns('dispute_handler_events')).map((c) => [c.name, [c.type, c.nullable]]),
    );
    expect(shape).toEqual({
      id: ['uuid', false],
      case_id: ['uuid', false],
      event_type: ['handler_event_type', false],
      from_user_id: ['uuid', true],
      to_user_id: ['uuid', true],
      actor_user_id: ['uuid', true],
      release_reason: ['handler_release_reason', true],
      occurred_at: ['timestamp with time zone', false],
      created_at: ['timestamp with time zone', false],
    });
  });

  it('has the columns of dispute_objections', async () => {
    const shape = Object.fromEntries(
      (await schema.columns('dispute_objections')).map((c) => [c.name, [c.type, c.nullable]]),
    );
    expect(shape).toEqual({
      id: ['uuid', false],
      case_id: ['uuid', false],
      kind: ['objection_kind', false],
      target_change_id: ['uuid', false],
      submitted_by_user_id: ['uuid', false],
      registered_at: ['timestamp with time zone', false],
      reason: ['text', true],
      expected_outcome: ['text', true],
      proposed_command: ['jsonb', true],
      observed_context_ref: ['text', true],
      status: ['objection_status', false],
      created_at: ['timestamp with time zone', false],
    });
  });

  it('has the columns of dispute_evidence', async () => {
    const shape = Object.fromEntries(
      (await schema.columns('dispute_evidence')).map((c) => [c.name, [c.type, c.nullable]]),
    );
    expect(shape).toEqual({
      id: ['uuid', false],
      objection_id: ['uuid', false],
      comment_version_id: ['uuid', true],
      attachment_id: ['uuid', true],
      card_change_id: ['uuid', true],
      created_at: ['timestamp with time zone', false],
    });
  });

  it('has exactly one check on dispute_cases', async () => {
    expect(await checkNames('dispute_cases')).toEqual(['dispute_cases_closed_at_iff_closed']);
  });
});

describe('Users referenced by dispute rows cannot be deleted (ERD §5.1, §3.7 items 74-78)', () => {
  it('declares the five foreign keys to users as RESTRICT and not deferrable', async () => {
    const summary: string[] = [];
    for (const table of ['dispute_cases', 'dispute_handler_events', 'dispute_objections']) {
      for (const c of await schema.constraints(table)) {
        if (c.contype === 'f' && c.referencesTable === 'users') {
          summary.push(`${c.name} ${String(c.deleteAction)} ${String(c.deferrable)}`);
        }
      }
    }
    expect(summary.sort()).toEqual([
      'dispute_cases_handler_user_id_fkey r false',
      'dispute_handler_events_actor_user_id_fkey r false',
      'dispute_handler_events_from_user_id_fkey r false',
      'dispute_handler_events_to_user_id_fkey r false',
      'dispute_objections_submitted_by_user_id_fkey r false',
    ]);
  });

  it.each([
    ['dispute_cases_handler_user_id_fkey', 'case'],
    ['dispute_handler_events_from_user_id_fkey', 'from'],
    ['dispute_handler_events_to_user_id_fkey', 'to'],
    ['dispute_handler_events_actor_user_id_fkey', 'actor'],
    ['dispute_objections_submitted_by_user_id_fkey', 'objection'],
  ])('rejects deleting a user referenced through %s', async (constraint, where) => {
    const userId = await insertUser(schema.client);
    if (where === 'case') {
      await insertDisputeCase(schema.client, { handlerUserId: userId });
    } else if (where === 'objection') {
      await insertDisputeObjection(schema.client, { submittedByUserId: userId });
    } else {
      const { caseId } = await insertDisputeCase(schema.client);
      await accepts(
        eventStatement(caseId, 'TRANSFERRED', {
          fromUserId: where === 'from' ? userId : null,
          toUserId: where === 'to' ? userId : null,
          actorUserId: where === 'actor' ? userId : null,
        }),
      );
    }
    await schema.expectViolation('DELETE FROM users WHERE id = $1', [userId], {
      code: RESTRICT_VIOLATION,
      constraint,
    });
  });

  it('accepts deleting a user that no dispute row references', async () => {
    const lonely = await insertUser(schema.client);
    await insertDisputeCase(schema.client);
    await schema.client.query('DELETE FROM users WHERE id = $1', [lonely]);
    expect(await scalar('SELECT count(*) FROM users WHERE id = $1', [lonely])).toBe('0');
  });
});
