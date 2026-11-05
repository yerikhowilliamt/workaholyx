// B1.9 receipts, deletion records and jobs (ERD §2.6 CardDeletionRecord, §2.7 OperationReceipt and Job,
// §3.5 item 55, §3.7 items 80-81, §5.1 no foreign key, §2.8 enums) on real PostgreSQL. The three
// tables outlive or ignore the card subtree on purpose: OperationReceipt.cardId, OperationReceipt.targetId
// and CardDeletionRecord.cardId have no foreign key, and a Job payload references nothing. Each test
// that says "no foreign key" writes a row that points at nothing and reads the catalog. Each rejected
// statement breaks exactly one constraint and is checked by SQLSTATE and constraint name; each is
// paired with a write it accepts.
import { randomBytes } from 'node:crypto';
import { uuidv7 } from '../../../src/common/ids/uuidv7';
import {
  insertCard,
  insertCardDeletionRecord,
  insertJob,
  insertOperationReceipt,
  insertUser,
  insertWorkspace,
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

/** Every foreign key of the table as `name -> table delete-action deferrable`, sorted. */
async function foreignKeys(table: string): Promise<string[]> {
  return (await schema.constraints(table))
    .filter((c) => c.contype === 'f')
    .map(
      (c) =>
        `${c.name} -> ${String(c.referencesTable)} ${String(c.deleteAction)} ${String(c.deferrable)}`,
    )
    .sort();
}

// ---------------------------------------------------------------------------------------------
// OperationReceipt
// ---------------------------------------------------------------------------------------------

describe('OperationReceipt.cardId and targetId have no foreign key (ERD §2.7, §5.1)', () => {
  it('accepts a receipt whose cardId and targetId match no row', async () => {
    const cardId = uuidv7();
    const targetId = uuidv7();
    const { receiptId } = await insertOperationReceipt(schema.client, {
      cardId,
      targetId,
      targetType: 'comment',
    });
    expect(
      await scalar(
        'SELECT count(*) FROM operation_receipts WHERE id = $1 AND card_id = $2 AND target_id = $3',
        [receiptId, cardId, targetId],
      ),
    ).toBe('1');
    expect(await scalar('SELECT count(*) FROM cards WHERE id = $1', [cardId])).toBe('0');
  });

  it('accepts a receipt with no card and no target', async () => {
    await insertOperationReceipt(schema.client);
  });

  it('shows in the catalog that only the actor has a foreign key', async () => {
    expect(await foreignKeys('operation_receipts')).toEqual([
      'operation_receipts_actor_user_id_fkey -> users r false',
    ]);
    const onColumn = (await schema.constraints('operation_receipts')).filter(
      (c) => c.columns.includes('card_id') || c.columns.includes('target_id'),
    );
    expect(onColumn).toEqual([]);
  });

  it('keeps a receipt when its card is deleted', async () => {
    const { cardId } = await insertCard(schema.client);
    const { receiptId } = await insertOperationReceipt(schema.client, { cardId });
    await schema.client.query('DELETE FROM cards WHERE id = $1', [cardId]);
    expect(await scalar('SELECT count(*) FROM operation_receipts WHERE id = $1', [receiptId])).toBe(
      '1',
    );
  });
});

describe('OperationReceipt (ERD §2.7)', () => {
  it('has the primary key id, a client-generated UUID that cannot be registered twice', async () => {
    const first = await insertOperationReceipt(schema.client);
    await schema.expectViolation(
      `INSERT INTO operation_receipts (id, actor_user_id, command_type, payload_hash, status)
       VALUES ($1, $2, 'test.command', $3, 'APPLIED')`,
      [first.receiptId, first.actorUserId, randomBytes(32)],
      { code: UNIQUE_VIOLATION, constraint: 'operation_receipts_pkey' },
    );
  });

  it('rejects an actor that does not exist and accepts one that does', async () => {
    await schema.expectViolation(
      `INSERT INTO operation_receipts (id, actor_user_id, command_type, payload_hash, status)
       VALUES ($1, $2, 'test.command', $3, 'APPLIED')`,
      [uuidv7(), uuidv7(), randomBytes(32)],
      { code: FOREIGN_KEY_VIOLATION, constraint: 'operation_receipts_actor_user_id_fkey' },
    );
    await insertOperationReceipt(schema.client, { actorUserId: await insertUser(schema.client) });
  });

  it('rejects deleting the actor of a receipt (RESTRICT)', async () => {
    const { actorUserId } = await insertOperationReceipt(schema.client);
    await schema.expectViolation('DELETE FROM users WHERE id = $1', [actorUserId], {
      code: RESTRICT_VIOLATION,
      constraint: 'operation_receipts_actor_user_id_fkey',
    });
  });

  it.each(['APPLIED', 'REJECTED', 'DISPUTE_RECORDED', 'NOT_APPLIED'] as const)(
    'accepts the status %s and keeps the hash and the result reference',
    async (status) => {
      const payloadHash = randomBytes(32);
      const { receiptId } = await insertOperationReceipt(schema.client, {
        status,
        payloadHash,
        outcomeCode: 'OK',
        resultRef: '{"cardId":"x","version":3}',
      });
      const row = await schema.client.query<{ payload_hash: Buffer; result_ref: unknown }>(
        'SELECT payload_hash, result_ref FROM operation_receipts WHERE id = $1',
        [receiptId],
      );
      expect(row.rows[0]?.payload_hash.equals(payloadHash)).toBe(true);
      expect(row.rows[0]?.result_ref).toEqual({ cardId: 'x', version: 3 });
    },
  );

  it('has the column shapes of the ERD', async () => {
    const columns = await schema.columns('operation_receipts');
    const byName = Object.fromEntries(columns.map((c) => [c.name, c]));
    expect(byName.id).toMatchObject({ type: 'uuid', nullable: false });
    expect(byName.actor_user_id).toMatchObject({ type: 'uuid', nullable: false });
    expect(byName.command_type).toMatchObject({ type: 'text', nullable: false });
    expect(byName.payload_hash).toMatchObject({ type: 'bytea', nullable: false });
    expect(byName.target_type).toMatchObject({ type: 'text', nullable: true });
    expect(byName.target_id).toMatchObject({ type: 'uuid', nullable: true });
    expect(byName.card_id).toMatchObject({ type: 'uuid', nullable: true });
    expect(byName.status).toMatchObject({ type: 'operation_status', nullable: false });
    expect(byName.outcome_code).toMatchObject({ type: 'text', nullable: true });
    expect(byName.result_ref).toMatchObject({ type: 'jsonb', nullable: true });
    expect(byName.created_at).toMatchObject({ type: 'timestamp with time zone', nullable: false });
  });
});

// ---------------------------------------------------------------------------------------------
// CardDeletionRecord
// ---------------------------------------------------------------------------------------------

describe('CardDeletionRecord.cardId has no foreign key (ERD §2.6, §5.1)', () => {
  it('accepts a record whose cardId matches no card', async () => {
    const { cardId } = await insertCardDeletionRecord(schema.client);
    expect(await scalar('SELECT count(*) FROM cards WHERE id = $1', [cardId])).toBe('0');
    expect(
      await scalar('SELECT count(*) FROM card_deletion_records WHERE card_id = $1', [cardId]),
    ).toBe('1');
  });

  it('shows in the catalog that only the workspace and the user have a foreign key, and that cardId is the primary key alone', async () => {
    expect(await foreignKeys('card_deletion_records')).toEqual([
      'card_deletion_records_deleted_by_user_id_fkey -> users r false',
      'card_deletion_records_workspace_id_fkey -> workspaces r false',
    ]);
    const onCardId = (await schema.constraints('card_deletion_records')).filter((c) =>
      c.columns.includes('card_id'),
    );
    expect(onCardId.map((c) => `${c.name} ${c.contype}`)).toEqual(['card_deletion_records_pkey p']);
  });

  it('keeps a record when the card with the same ID is deleted', async () => {
    const { cardId } = await insertCard(schema.client);
    await insertCardDeletionRecord(schema.client, { cardId });
    await schema.client.query('DELETE FROM cards WHERE id = $1', [cardId]);
    expect(
      await scalar('SELECT count(*) FROM card_deletion_records WHERE card_id = $1', [cardId]),
    ).toBe('1');
  });
});

describe('CardDeletionRecord (ERD §2.6, §3.5 item 55, §3.7 item 80)', () => {
  const INSERT_RECORD = `INSERT INTO card_deletion_records (card_id, workspace_id, deleted_by_user_id, deleted_at)
    VALUES ($1, $2, $3, now())`;

  it('rejects a second record for one card ID (primary key) and accepts another card ID', async () => {
    const first = await insertCardDeletionRecord(schema.client);
    const userId = await insertUser(schema.client);
    await schema.expectViolation(INSERT_RECORD, [first.cardId, first.workspaceId, userId], {
      code: UNIQUE_VIOLATION,
      constraint: 'card_deletion_records_pkey',
    });
    await insertCardDeletionRecord(schema.client, { workspaceId: first.workspaceId });
  });

  it('rejects a workspace and a user that do not exist', async () => {
    const workspaceId = await insertWorkspace(schema.client);
    const userId = await insertUser(schema.client);
    await schema.expectViolation(INSERT_RECORD, [uuidv7(), uuidv7(), userId], {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'card_deletion_records_workspace_id_fkey',
    });
    await schema.expectViolation(INSERT_RECORD, [uuidv7(), workspaceId, uuidv7()], {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'card_deletion_records_deleted_by_user_id_fkey',
    });
  });

  it('rejects deleting the workspace or the user of a record (RESTRICT)', async () => {
    const deletedByUserId = await insertUser(schema.client);
    const { workspaceId } = await insertCardDeletionRecord(schema.client, { deletedByUserId });
    await schema.expectViolation('DELETE FROM workspaces WHERE id = $1', [workspaceId], {
      code: RESTRICT_VIOLATION,
      constraint: 'card_deletion_records_workspace_id_fkey',
    });
    await schema.expectViolation('DELETE FROM users WHERE id = $1', [deletedByUserId], {
      code: RESTRICT_VIOLATION,
      constraint: 'card_deletion_records_deleted_by_user_id_fkey',
    });
  });

  it('has the column shapes of the ERD', async () => {
    const columns = await schema.columns('card_deletion_records');
    const byName = Object.fromEntries(columns.map((c) => [c.name, c]));
    expect(byName.card_id).toMatchObject({ type: 'uuid', nullable: false });
    expect(byName.workspace_id).toMatchObject({ type: 'uuid', nullable: false });
    expect(byName.deleted_by_user_id).toMatchObject({ type: 'uuid', nullable: false });
    expect(byName.deleted_at).toMatchObject({ type: 'timestamp with time zone', nullable: false });
  });
});

// ---------------------------------------------------------------------------------------------
// Job
// ---------------------------------------------------------------------------------------------

describe('Job.idempotencyKey is unique (ERD §2.7)', () => {
  it('rejects a second job with the same key', async () => {
    await insertJob(schema.client, { idempotencyKey: 'send-email:1' });
    await schema.expectViolation(
      `INSERT INTO jobs (id, type, payload, status, idempotency_key, run_after, max_attempts)
       VALUES ($1, 'SEND_EMAIL', '{}', 'PENDING', $2, now(), 5)`,
      [uuidv7(), 'send-email:1'],
      { code: UNIQUE_VIOLATION, constraint: 'jobs_idempotency_key_key' },
    );
    expect(await scalar('SELECT count(*) FROM jobs', [])).toBe('1');
  });

  it('accepts a job with another key, and a key that differs only in case', async () => {
    await insertJob(schema.client, { idempotencyKey: 'send-email:1' });
    await insertJob(schema.client, { idempotencyKey: 'send-email:2' });
    await insertJob(schema.client, { idempotencyKey: 'SEND-EMAIL:1' });
    expect(await scalar('SELECT count(*) FROM jobs', [])).toBe('3');
  });

  it('is a unique index on idempotency_key', async () => {
    const index = (await schema.indexes('jobs')).find((i) => i.name === 'jobs_idempotency_key_key');
    expect(index).toMatchObject({
      unique: true,
      primary: false,
      keys: ['idempotency_key'],
      predicate: null,
    });
  });
});

describe('Job payloads reference nothing (ERD §2.7, §5.1)', () => {
  it('accepts a job whose payload names a card that does not exist', async () => {
    const cardId = uuidv7();
    const id = await insertJob(schema.client, {
      type: 'PURGE_CARD',
      payload: JSON.stringify({ cardId }),
    });
    expect(await scalar("SELECT payload->>'cardId' FROM jobs WHERE id = $1", [id])).toBe(cardId);
    expect(await scalar('SELECT count(*) FROM cards WHERE id = $1', [cardId])).toBe('0');
  });

  it('has no foreign key at all', async () => {
    expect(await foreignKeys('jobs')).toEqual([]);
  });

  it('keeps a job when the card its payload names is deleted', async () => {
    const { cardId } = await insertCard(schema.client);
    const id = await insertJob(schema.client, { payload: JSON.stringify({ cardId }) });
    await schema.client.query('DELETE FROM cards WHERE id = $1', [cardId]);
    expect(await scalar('SELECT count(*) FROM jobs WHERE id = $1', [id])).toBe('1');
  });
});

describe('Job columns (ERD §2.7)', () => {
  it('has the column shapes and defaults of the ERD', async () => {
    const columns = await schema.columns('jobs');
    const byName = Object.fromEntries(columns.map((c) => [c.name, c]));
    expect(byName.id).toMatchObject({ type: 'uuid', nullable: false });
    expect(byName.type).toMatchObject({ type: 'job_type', nullable: false });
    expect(byName.payload).toMatchObject({ type: 'jsonb', nullable: false });
    expect(byName.status).toMatchObject({ type: 'job_status', nullable: false });
    expect(byName.idempotency_key).toMatchObject({ type: 'text', nullable: false });
    expect(byName.run_after).toMatchObject({ type: 'timestamp with time zone', nullable: false });
    expect(byName.attempts).toMatchObject({ type: 'integer', nullable: false, default: '0' });
    expect(byName.max_attempts).toMatchObject({ type: 'integer', nullable: false, default: null });
    expect(byName.lease_owner).toMatchObject({ type: 'text', nullable: true });
    expect(byName.lease_generation).toMatchObject({
      type: 'bigint',
      nullable: false,
      default: '0',
    });
    expect(byName.lease_expires_at).toMatchObject({
      type: 'timestamp with time zone',
      nullable: true,
    });
    expect(byName.last_error).toMatchObject({ type: 'text', nullable: true });
    expect(byName.completed_at).toMatchObject({
      type: 'timestamp with time zone',
      nullable: true,
    });
  });

  it('gives attempts and leaseGeneration the value 0 when they are not written', async () => {
    const id = uuidv7();
    await schema.client.query(
      `INSERT INTO jobs (id, type, payload, status, idempotency_key, run_after, max_attempts)
       VALUES ($1, 'SEND_EMAIL', '{}', 'PENDING', $2, now(), 5)`,
      [id, `job-${id}`],
    );
    const row = await schema.client.query<{ attempts: number; lease_generation: string }>(
      'SELECT attempts, lease_generation FROM jobs WHERE id = $1',
      [id],
    );
    expect(row.rows[0]).toEqual({ attempts: 0, lease_generation: '0' });
  });

  it('rejects a job without a payload and accepts an empty object', async () => {
    await expect(
      schema.client.query(
        `INSERT INTO jobs (id, type, payload, status, idempotency_key, run_after, max_attempts)
         VALUES ($1, 'SEND_EMAIL', NULL, 'PENDING', 'no-payload', now(), 5)`,
        [uuidv7()],
      ),
    ).rejects.toThrow(/null value in column "payload"/);
    await insertJob(schema.client, { payload: '{}' });
  });
});

// ---------------------------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------------------------

const JOB_TYPES = [
  'SEND_EMAIL',
  'VERIFY_CHANGE_ANCHOR',
  'FINALIZE_CHANGE_WINDOW',
  'CLEAN_RETAINED_FILE',
  'CLEAN_UPLOAD_ATTEMPT',
  'PURGE_CARD',
  'RELEASE_HANDLER',
  'CHECK_DELETION_JOURNAL',
] as const;
const JOB_STATUSES = ['PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED_RETRYABLE', 'DEAD'] as const;

describe('Enums (ERD §2.8)', () => {
  it('OperationStatus has its values in order', async () => {
    expect(await schema.enumValues('operation_status')).toEqual([
      'APPLIED',
      'REJECTED',
      'DISPUTE_RECORDED',
      'NOT_APPLIED',
    ]);
  });

  it('JobType has its values in order', async () => {
    expect(await schema.enumValues('job_type')).toEqual([...JOB_TYPES]);
  });

  it('JobStatus has its values in order', async () => {
    expect(await schema.enumValues('job_status')).toEqual([...JOB_STATUSES]);
  });

  it.each(JOB_TYPES)('accepts the job type %s', async (type) => {
    await insertJob(schema.client, { type });
  });

  it.each(JOB_STATUSES)('accepts the job status %s', async (status) => {
    await insertJob(schema.client, { status });
  });

  it('rejects a job type, a job status and an operation status that are not in the enums', async () => {
    await expect(insertJob(schema.client, { type: 'SEND_SMS' as never })).rejects.toThrow(
      /invalid input value for enum job_type/,
    );
    await expect(insertJob(schema.client, { status: 'CANCELLED' as never })).rejects.toThrow(
      /invalid input value for enum job_status/,
    );
    await expect(
      insertOperationReceipt(schema.client, { status: 'PENDING' as never }),
    ).rejects.toThrow(/invalid input value for enum operation_status/);
  });
});
