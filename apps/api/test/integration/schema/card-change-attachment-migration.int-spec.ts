// B10.8 migration (ERD §2.3 `CardChange.attachmentId`): the whole of `migration.sql`, Part 1 and
// Part 2, run against rows in the shape that existed before it, where the column did not exist.
// B11.1 migration: the backfill and the CHECK, run against rows the previous release wrote without
// the column.
//
// The database is a clone of the migrated template under its own key, so dropping the column here
// touches no other test file. The rows are written with the fixtures, then put back into the old
// shape by dropping the column (its index and foreign key go with it), and the migration file runs
// as written: it is read from disk, so a change to the migration changes this test. Old
// migrations are not replayed one by one because the fixtures write the current schema.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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

const MIGRATION = join(
  __dirname,
  '../../../prisma/migrations/20261213123800_card_change_attachment/migration.sql',
);
const sql = readFileSync(MIGRATION, 'utf8');

const CHECK_MIGRATION = join(
  __dirname,
  '../../../prisma/migrations/20261215082300_card_change_attachment_check/migration.sql',
);
const checkSql = readFileSync(CHECK_MIGRATION, 'utf8');
const CHECK_NAME = 'card_changes_attachment_id_iff_attachment_change';

let db: TestDatabase;
let schema: SchemaSession;

beforeAll(async () => {
  db = await connectTestDatabase('card_change_attachment');
  schema = await openSchemaSession(db);
});

afterAll(async () => {
  await schema.close();
  await db.disconnect();
});

beforeEach(async () => {
  await db.reset();
});

afterEach(async () => {
  // The next test, and every later test file of this worker that shares the database, needs the
  // migrated shape back whatever this test did. Dropping the column drops the CHECK with it, and
  // the CHECK would refuse the rows a test left behind, so the data goes first.
  await db.reset();
  await schema.client.query('ALTER TABLE card_changes DROP COLUMN IF EXISTS attachment_id');
  await schema.client.query(sql);
  await schema.client.query(checkSql);
});

/** Puts `card_changes` back into the shape that existed before the migration. */
async function unmigrate(): Promise<void> {
  await schema.client.query('ALTER TABLE card_changes DROP COLUMN attachment_id');
}

async function attachmentOf(changeId: string): Promise<string | null> {
  const result = await schema.client.query<{ attachment_id: string | null }>(
    'SELECT attachment_id FROM card_changes WHERE id = $1',
    [changeId],
  );
  return result.rows[0]?.attachment_id ?? null;
}

describe('the card_change_attachment migration on rows of the old shape', () => {
  it('names the file on every attachment change, added or removed, whatever the file state now', async () => {
    const { cardId } = await insertCard(schema.client);
    const active = await insertAttachment(schema.client, { cardId });
    const removed = await insertAttachment(schema.client, {
      cardId,
      state: 'REMOVED',
      withRemoval: true,
    });
    const purged = await insertAttachment(schema.client, {
      cardId,
      state: 'PURGED',
      withRemoval: true,
      purgedAt: new Date(),
    });
    const other = await insertCardChange(schema.client, { cardId, changeType: 'STARTED' });
    await unmigrate();

    await schema.client.query(sql);

    expect({
      activeAdded: await attachmentOf(active.addedChangeId),
      removedAdded: await attachmentOf(removed.addedChangeId),
      removedRemoval: await attachmentOf(removed.removedChangeId ?? ''),
      purgedAdded: await attachmentOf(purged.addedChangeId),
      purgedRemoval: await attachmentOf(purged.removedChangeId ?? ''),
      notAFileChange: await attachmentOf(other),
    }).toEqual({
      activeAdded: active.attachmentId,
      removedAdded: removed.attachmentId,
      removedRemoval: removed.attachmentId,
      purgedAdded: purged.attachmentId,
      purgedRemoval: purged.attachmentId,
      notAFileChange: null,
    });
  });

  it('leaves the foreign key deferrable and the index in place, and the old release can still insert an attachment change without a file', async () => {
    await unmigrate();
    await schema.client.query(sql);

    const [foreignKey] = (await schema.constraints('card_changes')).filter(
      (constraint) => constraint.name === 'card_changes_attachment_id_fkey',
    );
    expect(foreignKey).toMatchObject({ deleteAction: 'c', deferrable: true, deferred: true });
    expect(
      (await schema.indexes('card_changes')).some(
        (index) => index.name === 'card_changes_attachment_id_idx',
      ),
    ).toBe(true);
    await insertCardChange(schema.client, { changeType: 'ATTACHMENT_ADDED' });
  });
});

/**
 * Puts the attachment changes into the shape the previous release leaves in a deploy window: the
 * CHECK does not exist yet and no attachment change names its file.
 */
async function writtenByThePreviousRelease(): Promise<void> {
  await schema.client.query(`ALTER TABLE card_changes DROP CONSTRAINT ${CHECK_NAME}`);
  await schema.client.query(
    `UPDATE card_changes SET attachment_id = NULL
      WHERE change_type IN ('ATTACHMENT_ADDED', 'ATTACHMENT_REMOVED')`,
  );
}

async function checkIsValidated(): Promise<boolean | undefined> {
  const result = await schema.client.query<{ convalidated: boolean }>(
    'SELECT convalidated FROM pg_constraint WHERE conname = $1',
    [CHECK_NAME],
  );
  return result.rows[0]?.convalidated;
}

describe('the card_change_attachment_check migration on rows the previous release wrote (B11.1)', () => {
  it('names the file on every attachment change left without one, then adds the check validated', async () => {
    const { cardId } = await insertCard(schema.client);
    const active = await insertAttachment(schema.client, { cardId });
    const removed = await insertAttachment(schema.client, {
      cardId,
      state: 'REMOVED',
      withRemoval: true,
    });
    const purged = await insertAttachment(schema.client, {
      cardId,
      state: 'PURGED',
      withRemoval: true,
      purgedAt: new Date(),
    });
    const other = await insertCardChange(schema.client, { cardId, changeType: 'STARTED' });
    await writtenByThePreviousRelease();
    expect(await attachmentOf(active.addedChangeId)).toBeNull();

    await schema.client.query(checkSql);

    expect({
      activeAdded: await attachmentOf(active.addedChangeId),
      removedAdded: await attachmentOf(removed.addedChangeId),
      removedRemoval: await attachmentOf(removed.removedChangeId ?? ''),
      purgedAdded: await attachmentOf(purged.addedChangeId),
      purgedRemoval: await attachmentOf(purged.removedChangeId ?? ''),
      notAFileChange: await attachmentOf(other),
      validated: await checkIsValidated(),
    }).toEqual({
      activeAdded: active.attachmentId,
      removedAdded: removed.attachmentId,
      removedRemoval: removed.attachmentId,
      purgedAdded: purged.attachmentId,
      purgedRemoval: purged.attachmentId,
      notAFileChange: null,
      validated: true,
    });
  });

  it('leaves a resolution change that took a removed file as its removal link without a file, and adds the check', async () => {
    const { cardId } = await insertCard(schema.client);
    const file = await insertAttachment(schema.client, { cardId });
    // A decision that reverts an upload makes the file REMOVED and points removed_change_id at its own
    // RESOLUTION_APPLIED change, which is not an ATTACHMENT_REMOVED change and names no file.
    const { caseId } = await insertDisputeCase(schema.client, {
      cardId,
      status: 'CLOSED',
      closedAt: new Date(),
    });
    const { decisionId } = await insertDisputeDecision(schema.client, { caseId });
    const resolutionId = uuidv7();
    await schema.client.query(
      `INSERT INTO card_changes (id, card_id, sequence, change_type, actor_user_id, decision_id,
         base_card_version, resulting_card_version, persisted_at, dispute_closes_at, finality)
       VALUES ($1, $2,
         (SELECT COALESCE(MAX(sequence), 0) + 1 FROM card_changes WHERE card_id = $2),
         'RESOLUTION_APPLIED', $3, $4, 0, 0, now(), NULL, 'NOT_APPLICABLE')`,
      [resolutionId, cardId, await insertUser(schema.client), decisionId],
    );
    await schema.client.query(
      `UPDATE attachments SET state = 'REMOVED', removed_change_id = $2 WHERE id = $1`,
      [file.attachmentId, resolutionId],
    );
    await writtenByThePreviousRelease();

    await schema.client.query(checkSql);

    expect({
      added: await attachmentOf(file.addedChangeId),
      resolution: await attachmentOf(resolutionId),
      validated: await checkIsValidated(),
    }).toEqual({ added: file.attachmentId, resolution: null, validated: true });
  });

  it('fails on a removal whose file a decision restored, and changes no other row', async () => {
    const { cardId } = await insertCard(schema.client);
    const backfillable = await insertAttachment(schema.client, { cardId });
    const restored = await insertAttachment(schema.client, {
      cardId,
      state: 'REMOVED',
      withRemoval: true,
    });
    // A decision that restores a file clears removedChangeId and sets the state back in one write.
    await schema.client.query(
      `UPDATE attachments SET state = 'ACTIVE', removed_change_id = NULL WHERE id = $1`,
      [restored.attachmentId],
    );
    await writtenByThePreviousRelease();

    await schema.expectViolation(checkSql, [], { code: '23514', constraint: CHECK_NAME });

    // The backfill of the file that could be placed was rolled back with the failed check.
    expect(await attachmentOf(backfillable.addedChangeId)).toBeNull();
    expect(await attachmentOf(restored.removedChangeId ?? '')).toBeNull();
    expect(await checkIsValidated()).toBeUndefined();
  });
});
