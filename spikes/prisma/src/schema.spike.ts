// B0.4 capabilities 3, 8 and 10: objects applied by the hand-written migration.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';

import { type Client, createClient } from './db.js';
import { expectSqlState } from './support.js';

let db: Client;

before(() => {
  db = createClient();
});

after(async () => {
  await db.$disconnect();
});

void describe('capability 3: hand-written migration objects are enforced', () => {
  void it('partial UNIQUE: one non-ENDED membership per (organization, user)', async () => {
    const organizationId = randomUUID();
    const userId = randomUUID();
    const base = { organizationId, userId, role: 'MEMBER' };
    await db.membership.create({ data: { id: randomUUID(), ...base, status: 'ENDED' } });
    await db.membership.create({ data: { id: randomUUID(), ...base, status: 'ENDED' } });
    await db.membership.create({ data: { id: randomUUID(), ...base, status: 'ACTIVE' } });
    await expectSqlState(
      db.membership.create({ data: { id: randomUUID(), ...base, status: 'DEACTIVATED' } }),
      '23505',
    );
  });

  void it('CHECK constraints reject invalid rows', async () => {
    await expectSqlState(
      db.membership.create({
        data: {
          id: randomUUID(),
          organizationId: randomUUID(),
          userId: randomUUID(),
          role: 'MEMBER',
          status: 'UNKNOWN',
        },
      }),
      '23514',
    );
    await expectSqlState(
      db.card.create({
        data: {
          id: randomUUID(),
          boardId: randomUUID(),
          status: 'TODO',
          columnPosition: 0,
          title: '   ',
        },
      }),
      '23514',
    );
  });

  void it('DEFERRABLE INITIALLY DEFERRED unique: positions can be swapped inside one transaction', async () => {
    const boardId = randomUUID();
    const a = randomUUID();
    const b = randomUUID();
    await db.card.createMany({
      data: [
        { id: a, boardId, status: 'TODO', columnPosition: 0, title: 'a' },
        { id: b, boardId, status: 'TODO', columnPosition: 1, title: 'b' },
      ],
    });

    // The first update makes the positions collide; the check waits for COMMIT.
    await db.$transaction(async (t) => {
      await t.card.update({ where: { id: a }, data: { columnPosition: 1 } });
      await t.card.update({ where: { id: b }, data: { columnPosition: 0 } });
    });
    const cards = await db.card.findMany({
      where: { boardId },
      orderBy: { columnPosition: 'asc' },
    });
    assert.deepEqual(
      cards.map((c) => c.id),
      [b, a],
    );

    // A collision that survives to COMMIT is still rejected.
    await expectSqlState(
      db.$transaction(async (t) => {
        await t.card.update({ where: { id: a }, data: { columnPosition: 0 } });
      }),
      '23505',
    );
  });

  void it('trigger: role may change only from MEMBER to OWNER', async () => {
    const id = randomUUID();
    await db.membership.create({
      data: {
        id,
        organizationId: randomUUID(),
        userId: randomUUID(),
        status: 'ACTIVE',
        role: 'MEMBER',
      },
    });
    await db.membership.update({ where: { id }, data: { role: 'OWNER' } });
    await expectSqlState(
      db.membership.update({ where: { id }, data: { role: 'MEMBER' } }),
      '23514',
    );
    assert.equal((await db.membership.findUniqueOrThrow({ where: { id } })).role, 'OWNER');
  });
});

void describe('capability 8: deferrable ON DELETE CASCADE foreign-key cycle', () => {
  const createDoneCard = async (): Promise<{ cardId: string; changeId: string }> => {
    const cardId = randomUUID();
    const changeId = randomUUID();
    // The card points at a change that does not exist yet: legal only because
    // the FK is checked at COMMIT.
    await db.$transaction(async (t) => {
      await t.$executeRaw`
        INSERT INTO spike_cards (id, board_id, status, column_position, title, outcome_change_id)
        VALUES (${cardId}::uuid, ${randomUUID()}::uuid, 'DONE', 0, 'done card', ${changeId}::uuid)`;
      await t.cardChange.create({ data: { id: changeId, cardId, kind: 'OUTCOME' } });
    });
    return { cardId, changeId };
  };

  const remaining = async (cardId: string, changeId: string): Promise<number[]> => [
    await db.card.count({ where: { id: cardId } }),
    await db.cardChange.count({ where: { id: changeId } }),
  ];

  void it('both FKs are ON DELETE CASCADE, DEFERRABLE INITIALLY DEFERRED', async () => {
    const rows = await db.$queryRaw<
      { conname: string; deferrable: boolean; deferred: boolean; del: string }[]
    >`
      SELECT conname, condeferrable AS deferrable, condeferred AS deferred, confdeltype::text AS del
      FROM pg_constraint
      WHERE conname IN ('spike_cards_outcome_change_id_fkey', 'spike_card_changes_card_id_fkey')
      ORDER BY conname`;
    assert.deepEqual(
      rows.map((r) => ({ ...r })),
      [
        { conname: 'spike_card_changes_card_id_fkey', deferrable: true, deferred: true, del: 'c' },
        {
          conname: 'spike_cards_outcome_change_id_fkey',
          deferrable: true,
          deferred: true,
          del: 'c',
        },
      ],
    );
  });

  void it('deletes card then change in one transaction', async () => {
    const { cardId, changeId } = await createDoneCard();
    await db.$transaction(async (t) => {
      await t.$executeRaw`DELETE FROM spike_cards WHERE id = ${cardId}::uuid`;
      await t.$executeRaw`DELETE FROM spike_card_changes WHERE id = ${changeId}::uuid`;
    });
    assert.deepEqual(await remaining(cardId, changeId), [0, 0]);
  });

  void it('deletes change then card in one transaction', async () => {
    const { cardId, changeId } = await createDoneCard();
    await db.$transaction(async (t) => {
      await t.$executeRaw`DELETE FROM spike_card_changes WHERE id = ${changeId}::uuid`;
      await t.$executeRaw`DELETE FROM spike_cards WHERE id = ${cardId}::uuid`;
    });
    assert.deepEqual(await remaining(cardId, changeId), [0, 0]);
  });

  void it('deleting the card alone cascades through the cycle (Prisma delete API)', async () => {
    const { cardId, changeId } = await createDoneCard();
    await db.card.delete({ where: { id: cardId } });
    assert.deepEqual(await remaining(cardId, changeId), [0, 0]);
  });
});

void describe('capability 10: expression partial UNIQUE, citext and JSON expression index', () => {
  void it('one PENDING invitation per (organization, COALESCE(workspace), citext email, role)', async () => {
    const organizationId = randomUUID();
    const invite = (email: string, workspaceId: string | null, status = 'PENDING') =>
      db.invitation.create({
        data: { id: randomUUID(), organizationId, workspaceId, email, role: 'MEMBER', status },
      });

    await invite('Alice@Example.com', null);
    // Case-insensitive (citext) and NULL workspace treated as one scope (COALESCE).
    await expectSqlState(invite('alice@example.COM', null), '23505');
    // Non-pending rows and other scopes are not constrained.
    await invite('alice@example.com', null, 'EXPIRED');
    await invite('alice@example.com', randomUUID());

    const found = await db.invitation.findMany({
      where: { organizationId, email: 'ALICE@EXAMPLE.COM', status: 'PENDING', workspaceId: null },
    });
    assert.equal(found.length, 1, 'citext equality through the Prisma query API');
    assert.equal(found[0]?.email, 'Alice@Example.com', 'original casing is preserved');
  });

  void it('the (payload->>cardId) expression index exists and is used', async () => {
    const cardId = randomUUID();
    await db.job.create({ data: { id: randomUUID(), payload: { cardId } } });
    const plan = await db.$transaction(async (t) => {
      await t.$executeRaw`SET LOCAL enable_seqscan = off`;
      return t.$queryRaw<{ 'QUERY PLAN': string }[]>`
        EXPLAIN SELECT id FROM spike_jobs WHERE payload ->> 'cardId' = ${cardId}`;
    });
    const text = plan.map((r) => r['QUERY PLAN']).join('\n');
    assert.match(text, /spike_jobs_payload_card_id_idx/);
    assert.equal(
      await db.job.count({ where: { payload: { path: ['cardId'], equals: cardId } } }),
      1,
    );
  });
});
