// B10.8 backfill (ERD §2.3 `CardChange.attachmentId`): the hand-written part of the migration
// `card_change_attachment`, run against rows in the shape that existed before it, where no
// attachment change named its file.
//
// The database is a clone of the migrated template under its own key, so dropping and re-adding
// the check here touches no other test file. The rows are written with the fixtures, then put back
// into the old shape (check dropped, `attachment_id` cleared), and Part 2 of `migration.sql` runs
// as written: it is read from the file, so a change to the migration changes this test.
// Part 1 (the column, index and foreign key) is Prisma's output and is proven by the catalog
// specs (`erd-schema`, `indexes`); old migrations are not replayed one by one because the fixtures
// write the current schema.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { insertAttachment, insertCard, insertCardChange } from '../../support/fixtures';
import { openSchemaSession, type SchemaSession } from '../../support/schema';
import { connectTestDatabase, type TestDatabase } from '../database';

jest.setTimeout(30_000);

const CHECK = 'card_changes_attachment_id_iff_attachment_change';
const MIGRATION = join(
  __dirname,
  '../../../prisma/migrations/20261213123800_card_change_attachment/migration.sql',
);

const sql = readFileSync(MIGRATION, 'utf8');
const PART_2 = sql.slice(sql.indexOf('-- Part 2: raw SQL'));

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
  await schema.client.query(`ALTER TABLE card_changes DROP CONSTRAINT IF EXISTS ${CHECK}`);
});

afterEach(async () => {
  // A test that left the check out must not leave it out for the next one.
  await schema.client.query(`ALTER TABLE card_changes DROP CONSTRAINT IF EXISTS ${CHECK}`);
});

/** Puts every attachment change back into the shape that existed before the column. */
async function forget(): Promise<void> {
  await schema.client.query('UPDATE card_changes SET attachment_id = NULL');
}

async function attachmentOf(changeId: string): Promise<string | null> {
  const result = await schema.client.query<{ attachment_id: string | null }>(
    'SELECT attachment_id FROM card_changes WHERE id = $1',
    [changeId],
  );
  return result.rows[0]?.attachment_id ?? null;
}

describe('the backfill of the card_change_attachment migration', () => {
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
    await forget();
    expect(await attachmentOf(active.addedChangeId)).toBeNull();

    await schema.client.query(PART_2);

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

  it('leaves the check in force: a change without a file is refused afterwards', async () => {
    await insertAttachment(schema.client);
    await forget();
    await schema.client.query(PART_2);

    await schema.expectViolation(
      `INSERT INTO card_changes (id, card_id, sequence, change_type, actor_user_id,
         base_card_version, resulting_card_version, persisted_at, finality)
       SELECT gen_random_uuid(), card_id, 99, 'ATTACHMENT_ADDED', actor_user_id, 0, 0, now(), 'OPEN'
         FROM card_changes LIMIT 1`,
      [],
      { code: '23514', constraint: CHECK },
    );
  });

  it('fails, and changes nothing, when an attachment change has no file to name', async () => {
    const { addedChangeId } = await insertAttachment(schema.client);
    // A change of the attachment kind that no file points at: nothing for the backfill to find.
    const orphan = await insertCardChange(schema.client, { changeType: 'STARTED' });
    await schema.client.query(
      "UPDATE card_changes SET change_type = 'ATTACHMENT_ADDED' WHERE id = $1",
      [orphan],
    );
    await forget();

    await expect(schema.client.query(PART_2)).rejects.toMatchObject({
      code: '23514',
      constraint: CHECK,
    });

    // Part 2 ran as one transaction, so the file the backfill did find is empty again.
    expect(await attachmentOf(addedChangeId)).toBeNull();
  });
});
