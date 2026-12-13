// B10.8 migration (ERD §2.3 `CardChange.attachmentId`): the whole of `migration.sql`, Part 1 and
// Part 2, run against rows in the shape that existed before it, where the column did not exist.
//
// The database is a clone of the migrated template under its own key, so dropping the column here
// touches no other test file. The rows are written with the fixtures, then put back into the old
// shape by dropping the column (its index and foreign key go with it), and the migration file runs
// as written: it is read from disk, so a change to the migration changes this test. Old
// migrations are not replayed one by one because the fixtures write the current schema.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { insertAttachment, insertCard, insertCardChange } from '../../support/fixtures';
import { openSchemaSession, type SchemaSession } from '../../support/schema';
import { connectTestDatabase, type TestDatabase } from '../database';

jest.setTimeout(30_000);

const MIGRATION = join(
  __dirname,
  '../../../prisma/migrations/20261213123800_card_change_attachment/migration.sql',
);
const sql = readFileSync(MIGRATION, 'utf8');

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
  // migrated shape back whatever this test did.
  await schema.client.query('ALTER TABLE card_changes DROP COLUMN IF EXISTS attachment_id');
  await schema.client.query(sql);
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
