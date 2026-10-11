// B1.8 disputes, second half (ERD §2.5 DisputeDecision and DisputeObjectionOutcome, §2.3
// CardChange.decisionId, §3.5 items 46-50, §5.1) on real PostgreSQL. Each rejected statement breaks
// exactly one constraint and is checked by SQLSTATE and constraint name; each is paired with a write it
// accepts. The cycle through decisionId (a resolution change points at its decision, the outcome points
// at both) is proven with an explicit transaction that COMMITs. The catalog test proves what a write
// cannot: all fourteen new foreign keys into the card subtree are ON DELETE CASCADE, DEFERRABLE and
// INITIALLY DEFERRED, and the six to users are RESTRICT. Cases, objections and evidence are in
// disputes.int-spec.ts.
import { uuidv7 } from '../../../src/common/ids/uuidv7';
import {
  insertCard,
  insertCardChange,
  insertDisputeCase,
  insertDisputeDecision,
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
// DisputeDecision
// ---------------------------------------------------------------------------------------------

const INSERT_DECISION = `INSERT INTO dispute_decisions (id, case_id, decided_by_user_id, reason,
    confirmed_case_revision, confirmed_impact)
  VALUES ($1, $2, $3, $4, 0, '{}'::jsonb)`;

async function decisionStatement(caseId: string, reason = 'Decided.'): Promise<Statement> {
  return [INSERT_DECISION, [uuidv7(), caseId, await insertUser(schema.client), reason]];
}

describe('DisputeDecision.caseId is unique (ERD §3.5 item 46, FR-30)', () => {
  it('rejects a second decision for one case', async () => {
    const { caseId } = await insertDisputeDecision(schema.client);
    await schema.expectViolation(...(await decisionStatement(caseId)), {
      code: UNIQUE_VIOLATION,
      constraint: 'dispute_decisions_case_id_key',
    });
    expect(await scalar('SELECT count(*) FROM dispute_decisions', [])).toBe('1');
  });

  it('accepts a decision for another case', async () => {
    await insertDisputeDecision(schema.client);
    const other = await insertDisputeCase(schema.client, {
      status: 'CLOSED',
      closedAt: new Date(),
    });
    await accepts(await decisionStatement(other.caseId));
  });

  it('is a unique index on case_id', async () => {
    const index = (await schema.indexes('dispute_decisions')).find(
      (i) => i.name === 'dispute_decisions_case_id_key',
    );
    expect(index).toMatchObject({
      unique: true,
      primary: false,
      keys: ['case_id'],
      predicate: null,
    });
  });
});

describe('DisputeDecision.reason (ERD §2.5, §1.1)', () => {
  // ERD §1.1 nonblank is btrim(col) <> '', and btrim removes spaces only: the application trims.
  it.each(['', ' ', '   '])('rejects blank text %j', async (reason) => {
    const { caseId } = await insertDisputeCase(schema.client, {
      status: 'CLOSED',
      closedAt: new Date(),
    });
    await schema.expectViolation(...(await decisionStatement(caseId, reason)), {
      code: CHECK_VIOLATION,
      constraint: 'dispute_decisions_reason_nonblank',
    });
  });

  it('rejects 5,001 code points and accepts 5,000, ASCII or outside the BMP', async () => {
    for (const unit of ['a', ASTRAL]) {
      const { caseId } = await insertDisputeCase(schema.client, {
        status: 'CLOSED',
        closedAt: new Date(),
      });
      await schema.expectViolation(...(await decisionStatement(caseId, unit.repeat(5001))), {
        code: CHECK_VIOLATION,
        constraint: 'dispute_decisions_reason_max_length',
      });
      await accepts(await decisionStatement(caseId, unit.repeat(5000)));
    }
  });

  it('has exactly two checks, and requires the reason, the confirmed revision and the impact', async () => {
    expect(await checkNames('dispute_decisions')).toEqual([
      'dispute_decisions_reason_max_length',
      'dispute_decisions_reason_nonblank',
    ]);
    const shape = Object.fromEntries(
      (await schema.columns('dispute_decisions')).map((c) => [c.name, [c.type, c.nullable]]),
    );
    expect(shape).toEqual({
      id: ['uuid', false],
      case_id: ['uuid', false],
      decided_by_user_id: ['uuid', false],
      reason: ['text', false],
      confirmed_case_revision: ['bigint', false],
      confirmed_impact: ['jsonb', false],
      created_at: ['timestamp with time zone', false],
    });
  });

  it('rejects, at COMMIT, a decision for a case or a user that does not exist', async () => {
    const { caseId } = await insertDisputeCase(schema.client, {
      status: 'CLOSED',
      closedAt: new Date(),
    });
    await schema.expectViolation(...(await decisionStatement(uuidv7())), {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'dispute_decisions_case_id_fkey',
    });
    await schema.expectViolation(INSERT_DECISION, [uuidv7(), caseId, uuidv7(), 'Decided.'], {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'dispute_decisions_decided_by_user_id_fkey',
    });
  });
});

// ---------------------------------------------------------------------------------------------
// DisputeObjectionOutcome
// ---------------------------------------------------------------------------------------------

const INSERT_OUTCOME = `INSERT INTO dispute_objection_outcomes (objection_id, decision_id, outcome,
    resulting_change_id)
  VALUES ($1, $2, $3, $4)`;

const INSERT_RESOLUTION = `INSERT INTO card_changes (id, card_id, sequence, change_type, actor_user_id,
    decision_id, base_card_version, resulting_card_version, persisted_at, dispute_closes_at,
    anchor_verified, finality)
  VALUES ($1, $2, $3, $4, $5, $6, 0, 0, now(), $7, false, $8)`;

/** The statement for a change; a `RESOLUTION_APPLIED` has no window and `NOT_APPLICABLE` finality. */
async function changeStatement(
  cardId: string,
  changeType: string,
  decisionId: string | null,
  id = uuidv7(),
): Promise<Statement> {
  const resolution = changeType === 'RESOLUTION_APPLIED';
  const next = await scalar(
    'SELECT COALESCE(MAX(sequence), 0) + 1 FROM card_changes WHERE card_id = $1',
    [cardId],
  );
  return [
    INSERT_RESOLUTION,
    [
      id,
      cardId,
      Number(next),
      changeType,
      await insertUser(schema.client),
      decisionId,
      resolution ? null : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      resolution ? 'NOT_APPLICABLE' : 'OPEN',
    ],
  ];
}

interface Resolved {
  cardId: string;
  caseId: string;
  decisionId: string;
  resolutionChangeId: string;
}

/** A card with a CLOSED case, its decision and a RESOLUTION_APPLIED change that applied it. */
async function resolved(): Promise<Resolved> {
  const { decisionId, caseId, cardId } = await insertDisputeDecision(schema.client);
  const resolutionChangeId = uuidv7();
  await accepts(
    await changeStatement(cardId, 'RESOLUTION_APPLIED', decisionId, resolutionChangeId),
  );
  return { cardId, caseId, decisionId, resolutionChangeId };
}

describe('DisputeObjectionOutcome.objectionId is the primary key (ERD §3.5 item 48)', () => {
  it('rejects a second outcome for one objection, and accepts one for another objection', async () => {
    const r = await resolved();
    const first = await insertDisputeObjection(schema.client, { caseId: r.caseId });
    await accepts([INSERT_OUTCOME, [first.objectionId, r.decisionId, 'PRESERVE_SAVED', null]]);
    await schema.expectViolation(
      INSERT_OUTCOME,
      [first.objectionId, r.decisionId, 'PRESERVE_SAVED', null],
      {
        code: UNIQUE_VIOLATION,
        constraint: 'dispute_objection_outcomes_pkey',
      },
    );
    const second = await insertDisputeObjection(schema.client, { caseId: r.caseId });
    await accepts([INSERT_OUTCOME, [second.objectionId, r.decisionId, 'PRESERVE_SAVED', null]]);
  });

  it('has the primary key (objection_id)', async () => {
    const key = (await schema.constraints('dispute_objection_outcomes')).find(
      (c) => c.contype === 'p',
    );
    expect(key).toMatchObject({
      name: 'dispute_objection_outcomes_pkey',
      columns: ['objection_id'],
    });
  });
});

describe('An outcome names its change unless the saved change is preserved (ERD §2.5)', () => {
  it.each(['SELECT_PROPOSAL', 'GRANT_CORRECTION'])(
    'rejects %s without a resulting change',
    async (outcome) => {
      const r = await resolved();
      const { objectionId } = await insertDisputeObjection(schema.client, { caseId: r.caseId });
      await schema.expectViolation(INSERT_OUTCOME, [objectionId, r.decisionId, outcome, null], {
        code: CHECK_VIOLATION,
        constraint: 'dispute_objection_outcomes_resulting_change_unless_preserved',
      });
    },
  );

  it.each(['PRESERVE_SAVED', 'SELECT_PROPOSAL', 'GRANT_CORRECTION'])(
    'accepts %s with a resulting change',
    async (outcome) => {
      const r = await resolved();
      const { objectionId } = await insertDisputeObjection(schema.client, { caseId: r.caseId });
      await accepts([INSERT_OUTCOME, [objectionId, r.decisionId, outcome, r.resolutionChangeId]]);
      expect(
        await scalar(
          'SELECT resulting_change_id FROM dispute_objection_outcomes WHERE objection_id = $1',
          [objectionId],
        ),
      ).toBe(r.resolutionChangeId);
    },
  );

  it('accepts PRESERVE_SAVED without a resulting change', async () => {
    const r = await resolved();
    const { objectionId } = await insertDisputeObjection(schema.client, { caseId: r.caseId });
    await accepts([INSERT_OUTCOME, [objectionId, r.decisionId, 'PRESERVE_SAVED', null]]);
  });

  it('rejects an update that clears the resulting change of a non-preserving outcome', async () => {
    const r = await resolved();
    const { objectionId } = await insertDisputeObjection(schema.client, { caseId: r.caseId });
    await accepts([
      INSERT_OUTCOME,
      [objectionId, r.decisionId, 'GRANT_CORRECTION', r.resolutionChangeId],
    ]);
    await schema.expectViolation(
      'UPDATE dispute_objection_outcomes SET resulting_change_id = NULL WHERE objection_id = $1',
      [objectionId],
      {
        code: CHECK_VIOLATION,
        constraint: 'dispute_objection_outcomes_resulting_change_unless_preserved',
      },
    );
  });

  it('does not check which kind an outcome fits: SELECT_PROPOSAL and GRANT_CORRECTION are command rules', async () => {
    const r = await resolved();
    const manual = await insertDisputeObjection(schema.client, { caseId: r.caseId });
    const conflict = await insertDisputeObjection(schema.client, {
      caseId: r.caseId,
      kind: 'CONFLICT_PROPOSAL',
    });
    await accepts([
      INSERT_OUTCOME,
      [manual.objectionId, r.decisionId, 'SELECT_PROPOSAL', r.resolutionChangeId],
    ]);
    await accepts([
      INSERT_OUTCOME,
      [conflict.objectionId, r.decisionId, 'GRANT_CORRECTION', r.resolutionChangeId],
    ]);
    expect(await checkNames('dispute_objection_outcomes')).toEqual([
      'dispute_objection_outcomes_resulting_change_unless_preserved',
    ]);
  });

  it('rejects, at COMMIT, an outcome for an objection, a decision or a change that does not exist', async () => {
    const r = await resolved();
    const { objectionId } = await insertDisputeObjection(schema.client, { caseId: r.caseId });
    await schema.expectViolation(INSERT_OUTCOME, [uuidv7(), r.decisionId, 'PRESERVE_SAVED', null], {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'dispute_objection_outcomes_objection_id_fkey',
    });
    await schema.expectViolation(INSERT_OUTCOME, [objectionId, uuidv7(), 'PRESERVE_SAVED', null], {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'dispute_objection_outcomes_decision_id_fkey',
    });
    await schema.expectViolation(
      INSERT_OUTCOME,
      [objectionId, r.decisionId, 'GRANT_CORRECTION', uuidv7()],
      {
        code: FOREIGN_KEY_VIOLATION,
        constraint: 'dispute_objection_outcomes_resulting_change_id_fkey',
      },
    );
  });
});

// ---------------------------------------------------------------------------------------------
// CardChange.decisionId
// ---------------------------------------------------------------------------------------------

describe('CardChange.decisionId is set iff RESOLUTION_APPLIED (ERD §2.3, §3.5 item 50)', () => {
  it('rejects a RESOLUTION_APPLIED change without a decision', async () => {
    const { cardId } = await insertCard(schema.client);
    await schema.expectViolation(...(await changeStatement(cardId, 'RESOLUTION_APPLIED', null)), {
      code: CHECK_VIOLATION,
      constraint: 'card_changes_decision_id_iff_resolution_applied',
    });
  });

  it.each(['CREATED', 'STARTED', 'APPROVED', 'METADATA_EDITED', 'DELETION_REQUESTED'])(
    'rejects a %s change that names a decision',
    async (changeType) => {
      const { decisionId, cardId } = await insertDisputeDecision(schema.client);
      await schema.expectViolation(...(await changeStatement(cardId, changeType, decisionId)), {
        code: CHECK_VIOLATION,
        constraint: 'card_changes_decision_id_iff_resolution_applied',
      });
    },
  );

  it('accepts a RESOLUTION_APPLIED change with a decision, and another change without one', async () => {
    const { decisionId, cardId } = await insertDisputeDecision(schema.client);
    await accepts(await changeStatement(cardId, 'RESOLUTION_APPLIED', decisionId));
    await accepts(await changeStatement(cardId, 'STARTED', null));
  });

  it('rejects an update that clears the decision of a resolution change, or sets one on another change', async () => {
    const r = await resolved();
    await schema.expectViolation(
      'UPDATE card_changes SET decision_id = NULL WHERE id = $1',
      [r.resolutionChangeId],
      { code: CHECK_VIOLATION, constraint: 'card_changes_decision_id_iff_resolution_applied' },
    );
    const started = uuidv7();
    await accepts(await changeStatement(r.cardId, 'STARTED', null, started));
    await schema.expectViolation(
      'UPDATE card_changes SET decision_id = $2 WHERE id = $1',
      [started, r.decisionId],
      { code: CHECK_VIOLATION, constraint: 'card_changes_decision_id_iff_resolution_applied' },
    );
  });

  it('is nullable and not unique: two resolution changes can apply one decision', async () => {
    const r = await resolved();
    const column = (await schema.columns('card_changes')).find((c) => c.name === 'decision_id');
    expect(column).toMatchObject({ type: 'uuid', nullable: true });
    await accepts(await changeStatement(r.cardId, 'RESOLUTION_APPLIED', r.decisionId));
    expect(
      await scalar('SELECT count(*) FROM card_changes WHERE decision_id = $1', [r.decisionId]),
    ).toBe('2');
    const indexes = await schema.indexes('card_changes');
    expect(indexes.filter((i) => i.unique && i.keys.includes('decision_id'))).toEqual([]);
  });

  it('rejects, at COMMIT, a decision that does not exist', async () => {
    const { cardId } = await insertCard(schema.client);
    await schema.expectViolation(
      ...(await changeStatement(cardId, 'RESOLUTION_APPLIED', uuidv7())),
      {
        code: FOREIGN_KEY_VIOLATION,
        constraint: 'card_changes_decision_id_fkey',
      },
    );
  });
});

describe('A resolution change and its decision are inserted in one transaction (ERD §5.1 cycle)', () => {
  it('commits the change, the case, the decision, the objection and the outcome in an order that points forward', async () => {
    const { cardId, changeId: createdChangeId } = await insertCard(schema.client);
    const userId = await insertUser(schema.client);
    const caseId = uuidv7();
    const decisionId = uuidv7();
    const objectionId = uuidv7();
    const resolutionId = uuidv7();
    await inTransaction(async () => {
      // Every row points at rows that do not exist yet: the outcome at the objection, the decision and
      // the change; the change at the decision; the decision at the case. Each is checked at COMMIT.
      await schema.client.query(INSERT_OUTCOME, [
        objectionId,
        decisionId,
        'GRANT_CORRECTION',
        resolutionId,
      ]);
      await schema.client.query(
        ...(await changeStatement(cardId, 'RESOLUTION_APPLIED', decisionId, resolutionId)),
      );
      await schema.client.query(INSERT_DECISION, [decisionId, caseId, userId, 'Granted.']);
      await schema.client.query(
        `INSERT INTO dispute_objections (id, case_id, kind, target_change_id, submitted_by_user_id,
           registered_at, reason, expected_outcome, status)
         VALUES ($1, $2, 'MANUAL_OBJECTION', $3, $4, now(), 'Wrong.', 'Fix it.', 'RESOLVED')`,
        [objectionId, caseId, createdChangeId, userId],
      );
      await schema.client.query(
        `INSERT INTO dispute_cases (id, card_id, origin, status, closed_at)
         VALUES ($1, $2, 'MANUAL', 'CLOSED', now())`,
        [caseId, cardId],
      );
      await schema.client.query('COMMIT');
    });
    expect(await scalar('SELECT decision_id FROM card_changes WHERE id = $1', [resolutionId])).toBe(
      decisionId,
    );
    expect(
      await scalar(
        'SELECT resulting_change_id FROM dispute_objection_outcomes WHERE objection_id = $1',
        [objectionId],
      ),
    ).toBe(resolutionId);
    expect(
      await scalar('SELECT count(*) FROM dispute_decisions WHERE case_id = $1', [caseId]),
    ).toBe('1');
  });

  it('rejects at COMMIT, and rolls the whole transaction back, when the decision never comes', async () => {
    const { cardId } = await insertCard(schema.client);
    await inTransaction(async () => {
      await schema.client.query(...(await changeStatement(cardId, 'RESOLUTION_APPLIED', uuidv7())));
      await schema.expectViolation('COMMIT', [], {
        code: FOREIGN_KEY_VIOLATION,
        constraint: 'card_changes_decision_id_fkey',
      });
    });
    expect(await scalar('SELECT count(*) FROM card_changes WHERE card_id = $1', [cardId])).toBe(
      '1',
    );
  });

  it('rejects at COMMIT an outcome whose resulting change never comes', async () => {
    const r = await resolved();
    const { objectionId } = await insertDisputeObjection(schema.client, { caseId: r.caseId });
    await inTransaction(async () => {
      await schema.client.query(INSERT_OUTCOME, [
        objectionId,
        r.decisionId,
        'GRANT_CORRECTION',
        uuidv7(),
      ]);
      await schema.expectViolation('COMMIT', [], {
        code: FOREIGN_KEY_VIOLATION,
        constraint: 'dispute_objection_outcomes_resulting_change_id_fkey',
      });
    });
    expect(await scalar('SELECT count(*) FROM dispute_objection_outcomes', [])).toBe('0');
  });
});

// ---------------------------------------------------------------------------------------------
// Catalog and purge
// ---------------------------------------------------------------------------------------------

describe('Card subtree foreign keys of the disputes (ERD §5.1, §3.5 items 38-51)', () => {
  const CASCADING = [
    ['dispute_cases', 'dispute_cases_card_id_fkey', 'cards'],
    ['dispute_handler_events', 'dispute_handler_events_case_id_fkey', 'dispute_cases'],
    ['dispute_objections', 'dispute_objections_case_id_fkey', 'dispute_cases'],
    ['dispute_objections', 'dispute_objections_target_change_id_fkey', 'card_changes'],
    ['dispute_evidence', 'dispute_evidence_objection_id_fkey', 'dispute_objections'],
    ['dispute_evidence', 'dispute_evidence_comment_version_id_fkey', 'comment_versions'],
    ['dispute_evidence', 'dispute_evidence_attachment_id_fkey', 'attachments'],
    ['dispute_evidence', 'dispute_evidence_card_change_id_fkey', 'card_changes'],
    ['dispute_decisions', 'dispute_decisions_case_id_fkey', 'dispute_cases'],
    [
      'dispute_objection_outcomes',
      'dispute_objection_outcomes_objection_id_fkey',
      'dispute_objections',
    ],
    [
      'dispute_objection_outcomes',
      'dispute_objection_outcomes_decision_id_fkey',
      'dispute_decisions',
    ],
    [
      'dispute_objection_outcomes',
      'dispute_objection_outcomes_resulting_change_id_fkey',
      'card_changes',
    ],
    ['card_changes', 'card_changes_decision_id_fkey', 'dispute_decisions'],
    ['card_assignment_changes', 'card_assignment_changes_during_case_id_fkey', 'dispute_cases'],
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

  it('declares the foreign keys to users of the six tables as RESTRICT and not deferrable, and nothing else', async () => {
    const tables = [
      'dispute_cases',
      'dispute_handler_events',
      'dispute_objections',
      'dispute_evidence',
      'dispute_decisions',
      'dispute_objection_outcomes',
    ];
    const others: string[] = [];
    const users: string[] = [];
    for (const table of tables) {
      for (const c of await schema.constraints(table)) {
        if (c.contype !== 'f') continue;
        if (CASCADING.some(([, name]) => name === c.name)) continue;
        others.push(c.name);
        users.push(
          `${c.name} -> ${String(c.referencesTable)} ${String(c.deleteAction)} ${String(c.deferrable)}`,
        );
      }
    }
    expect(users.sort()).toEqual([
      'dispute_cases_handler_user_id_fkey -> users r false',
      'dispute_decisions_decided_by_user_id_fkey -> users r false',
      'dispute_handler_events_actor_user_id_fkey -> users r false',
      'dispute_handler_events_from_user_id_fkey -> users r false',
      'dispute_handler_events_to_user_id_fkey -> users r false',
      'dispute_objections_submitted_by_user_id_fkey -> users r false',
    ]);
    expect(others).toHaveLength(6);
  });

  it('rejects deleting the user who decided a case (RESTRICT)', async () => {
    const decidedByUserId = await insertUser(schema.client);
    await insertDisputeDecision(schema.client, { decidedByUserId });
    await schema.expectViolation('DELETE FROM users WHERE id = $1', [decidedByUserId], {
      code: RESTRICT_VIOLATION,
      constraint: 'dispute_decisions_decided_by_user_id_fkey',
    });
  });

  it('deletes a card with its cases, objections, evidence, decision, outcome and resolution change, and keeps users and the board', async () => {
    const r = await resolved();
    const { objectionId } = await insertDisputeObjection(schema.client, { caseId: r.caseId });
    await insertDisputeEvidence(schema.client, { objectionId });
    await accepts([
      INSERT_OUTCOME,
      [objectionId, r.decisionId, 'GRANT_CORRECTION', r.resolutionChangeId],
    ]);
    await schema.client.query(
      `INSERT INTO dispute_handler_events (id, case_id, event_type, occurred_at)
       VALUES ($1, $2, 'CLAIMED', now())`,
      [uuidv7(), r.caseId],
    );
    const assignment = await insertCardChange(schema.client, {
      cardId: r.cardId,
      changeType: 'ASSIGNMENT_REPLACED',
    });
    await schema.client.query(
      `INSERT INTO card_assignment_changes (change_id, role, new_user_id, reason, during_case_id)
       VALUES ($1, 'ASSIGNEE', $2, 'MEMBER_LEFT', $3)`,
      [assignment, await insertUser(schema.client), r.caseId],
    );
    const boards = await scalar('SELECT count(*) FROM boards', []);
    const users = await scalar('SELECT count(*) FROM users', []);
    await schema.client.query('DELETE FROM cards WHERE id = $1', [r.cardId]);
    for (const table of [
      'dispute_cases',
      'dispute_handler_events',
      'dispute_objections',
      'dispute_evidence',
      'dispute_decisions',
      'dispute_objection_outcomes',
      'card_assignment_changes',
      'card_changes',
    ]) {
      expect(await scalar(`SELECT count(*) FROM ${table}`, [])).toBe('0');
    }
    expect(await scalar('SELECT count(*) FROM boards', [])).toBe(boards);
    expect(await scalar('SELECT count(*) FROM users', [])).toBe(users);
  });
});
