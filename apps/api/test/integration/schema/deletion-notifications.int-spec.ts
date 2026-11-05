// B1.9 deletion and notifications (ERD §2.6 CardDeletionRequest, §2.7 Notification, §3.5 items 52-54,
// §3.6 items 56-58, §3.7 items 82-83, §5.1 foreign keys, §5.2 partial unique and unique, §2.8 enums)
// on real PostgreSQL. Each rejected statement breaks exactly one constraint and is checked by SQLSTATE
// and constraint name; each is paired with a write it accepts. The six foreign keys into the card
// subtree are CASCADE, DEFERRABLE and INITIALLY DEFERRED: the catalog shows it, and an explicit
// transaction that COMMITs shows that a row may be inserted before the row it points to. Receipts,
// deletion records and jobs are in receipts-jobs.int-spec.ts. Two things are not constraints, and
// a test states that they are accepted: purgeAuthorizedAt on a PENDING request (the ERD names no
// "set iff" rule for it) and a system notification with no actor (only the "not the actor" check
// exists).
import { uuidv7 } from '../../../src/common/ids/uuidv7';
import {
  insertCard,
  insertCardChange,
  insertCardDeletionRequest,
  insertDisputeCase,
  insertDisputeDecision,
  insertNotification,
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

const checkNames = async (table: string): Promise<string[]> =>
  (await schema.constraints(table)).filter((c) => c.contype === 'c').map((c) => c.name);

/** A new `DELETION_REQUESTED` change on the card, so that a request has a change of its own. */
const newRequestChange = (cardId: string): Promise<string> =>
  insertCardChange(schema.client, { cardId, changeType: 'DELETION_REQUESTED' });

/** A decision of a `CLOSED` case on the card, for a request to be rejected by. */
async function decisionOn(cardId: string): Promise<string> {
  const { caseId } = await insertDisputeCase(schema.client, {
    cardId,
    status: 'CLOSED',
    closedAt: new Date(),
  });
  return (await insertDisputeDecision(schema.client, { caseId })).decisionId;
}

// ---------------------------------------------------------------------------------------------
// CardDeletionRequest
// ---------------------------------------------------------------------------------------------

const INSERT_REQUEST = `INSERT INTO card_deletion_requests (id, card_id, change_id, status,
  rejected_by_decision_id) VALUES ($1, $2, $3, $4, $5)`;

function requestStatement(
  cardId: string,
  changeId: string,
  status: string,
  decisionId: string | null = null,
): Statement {
  return [INSERT_REQUEST, [uuidv7(), cardId, changeId, status, decisionId]];
}

describe('At most one active deletion request per card (ERD §5.2, §3.5 item 52, FR-33)', () => {
  it('rejects a second PENDING request on one card', async () => {
    const { cardId } = await insertCardDeletionRequest(schema.client);
    await schema.expectViolation(
      ...requestStatement(cardId, await newRequestChange(cardId), 'PENDING'),
      { code: UNIQUE_VIOLATION, constraint: 'card_deletion_requests_card_id_active_key' },
    );
    expect(
      await scalar('SELECT count(*) FROM card_deletion_requests WHERE card_id = $1', [cardId]),
    ).toBe('1');
  });

  it('rejects a PURGE_AUTHORIZED request beside a PENDING one, and a PENDING one beside a PURGE_AUTHORIZED one', async () => {
    const pending = await insertCardDeletionRequest(schema.client);
    await schema.expectViolation(
      ...requestStatement(
        pending.cardId,
        await newRequestChange(pending.cardId),
        'PURGE_AUTHORIZED',
      ),
      { code: UNIQUE_VIOLATION, constraint: 'card_deletion_requests_card_id_active_key' },
    );
    const authorized = await insertCardDeletionRequest(schema.client, {
      status: 'PURGE_AUTHORIZED',
    });
    await schema.expectViolation(
      ...requestStatement(authorized.cardId, await newRequestChange(authorized.cardId), 'PENDING'),
      { code: UNIQUE_VIOLATION, constraint: 'card_deletion_requests_card_id_active_key' },
    );
  });

  it('accepts a REJECTED request beside the active one, and any number of REJECTED requests', async () => {
    const { cardId } = await insertCardDeletionRequest(schema.client);
    const decisionId = await decisionOn(cardId);
    await accepts(requestStatement(cardId, await newRequestChange(cardId), 'REJECTED', decisionId));
    await accepts(requestStatement(cardId, await newRequestChange(cardId), 'REJECTED', decisionId));
    expect(
      await scalar('SELECT count(*) FROM card_deletion_requests WHERE card_id = $1', [cardId]),
    ).toBe('3');
  });

  it('accepts a PENDING request on another card', async () => {
    await insertCardDeletionRequest(schema.client);
    const other = await insertCard(schema.client);
    await accepts(requestStatement(other.cardId, await newRequestChange(other.cardId), 'PENDING'));
  });

  it('accepts a new PENDING request once the first one is REJECTED', async () => {
    const first = await insertCardDeletionRequest(schema.client);
    const decisionId = await decisionOn(first.cardId);
    await schema.client.query(
      `UPDATE card_deletion_requests SET status = 'REJECTED', rejected_by_decision_id = $2
        WHERE id = $1`,
      [first.requestId, decisionId],
    );
    await accepts(requestStatement(first.cardId, await newRequestChange(first.cardId), 'PENDING'));
  });

  it('rejects reactivating a REJECTED request while another one is active', async () => {
    const active = await insertCardDeletionRequest(schema.client);
    const decisionId = await decisionOn(active.cardId);
    const rejected = await insertCardDeletionRequest(schema.client, {
      cardId: active.cardId,
      status: 'REJECTED',
      rejectedByDecisionId: decisionId,
    });
    await schema.expectViolation(
      `UPDATE card_deletion_requests SET status = 'PENDING', rejected_by_decision_id = NULL
        WHERE id = $1`,
      [rejected.requestId],
      { code: UNIQUE_VIOLATION, constraint: 'card_deletion_requests_card_id_active_key' },
    );
  });

  it('is a unique partial index on card_id with the predicate PENDING or PURGE_AUTHORIZED', async () => {
    const index = (await schema.indexes('card_deletion_requests')).find(
      (i) => i.name === 'card_deletion_requests_card_id_active_key',
    );
    expect(index).toMatchObject({ unique: true, primary: false, keys: ['card_id'] });
    expect(index?.predicate).toMatch(/PENDING/);
    expect(index?.predicate).toMatch(/PURGE_AUTHORIZED/);
    expect(index?.predicate).not.toMatch(/REJECTED/);
  });
});

describe('CardDeletionRequest.rejectedByDecisionId is set iff REJECTED (ERD §2.6)', () => {
  it('rejects REJECTED without a decision', async () => {
    const { cardId } = await insertCard(schema.client);
    await schema.expectViolation(
      ...requestStatement(cardId, await newRequestChange(cardId), 'REJECTED'),
      {
        code: CHECK_VIOLATION,
        constraint: 'card_deletion_requests_rejected_by_decision_id_iff_rejected',
      },
    );
  });

  it.each(['PENDING', 'PURGE_AUTHORIZED'])('rejects %s with a decision', async (status) => {
    const { cardId } = await insertCard(schema.client);
    const decisionId = await decisionOn(cardId);
    await schema.expectViolation(
      ...requestStatement(cardId, await newRequestChange(cardId), status, decisionId),
      {
        code: CHECK_VIOLATION,
        constraint: 'card_deletion_requests_rejected_by_decision_id_iff_rejected',
      },
    );
  });

  it('accepts REJECTED with a decision, and PENDING and PURGE_AUTHORIZED without one', async () => {
    const rejected = await insertCard(schema.client);
    const decisionId = await decisionOn(rejected.cardId);
    await accepts(
      requestStatement(
        rejected.cardId,
        await newRequestChange(rejected.cardId),
        'REJECTED',
        decisionId,
      ),
    );
    for (const status of ['PENDING', 'PURGE_AUTHORIZED']) {
      const { cardId } = await insertCard(schema.client);
      await accepts(requestStatement(cardId, await newRequestChange(cardId), status));
    }
  });

  it('rejects rejecting a request without a decision, and accepts it with one', async () => {
    const { requestId, cardId } = await insertCardDeletionRequest(schema.client);
    await schema.expectViolation(
      "UPDATE card_deletion_requests SET status = 'REJECTED' WHERE id = $1",
      [requestId],
      {
        code: CHECK_VIOLATION,
        constraint: 'card_deletion_requests_rejected_by_decision_id_iff_rejected',
      },
    );
    const result = await schema.client.query(
      `UPDATE card_deletion_requests SET status = 'REJECTED', rejected_by_decision_id = $2
        WHERE id = $1`,
      [requestId, await decisionOn(cardId)],
    );
    expect(result.rowCount).toBe(1);
  });

  it('lists the check among the checks of the table', async () => {
    expect(await checkNames('card_deletion_requests')).toEqual([
      'card_deletion_requests_rejected_by_decision_id_iff_rejected',
    ]);
  });
});

describe('CardDeletionRequest.changeId is unique (ERD §3.5 item 53)', () => {
  it('rejects a second request that uses the same DELETION_REQUESTED change', async () => {
    const first = await insertCardDeletionRequest(schema.client);
    const decisionId = await decisionOn(first.cardId);
    await schema.expectViolation(
      ...requestStatement(first.cardId, first.changeId, 'REJECTED', decisionId),
      { code: UNIQUE_VIOLATION, constraint: 'card_deletion_requests_change_id_key' },
    );
  });

  it('accepts a second request on a different change', async () => {
    const first = await insertCardDeletionRequest(schema.client);
    const decisionId = await decisionOn(first.cardId);
    await accepts(
      requestStatement(first.cardId, await newRequestChange(first.cardId), 'REJECTED', decisionId),
    );
  });
});

describe('CardDeletionRequest.purgeAuthorizedAt (ERD §2.6)', () => {
  it('is accepted on a PENDING request and absent on a PURGE_AUTHORIZED one, because the ERD names no iff rule', async () => {
    const pending = await insertCardDeletionRequest(schema.client, {
      purgeAuthorizedAt: new Date(),
    });
    expect(
      await scalar(
        'SELECT count(*) FROM card_deletion_requests WHERE id = $1 AND purge_authorized_at IS NOT NULL',
        [pending.requestId],
      ),
    ).toBe('1');
    await insertCardDeletionRequest(schema.client, { status: 'PURGE_AUTHORIZED' });
  });
});

describe('CardDeletionRequest foreign keys (ERD §5.1, §3.5 items 52-54)', () => {
  it('rejects a card, a change and a decision that do not exist', async () => {
    const other = await insertCard(schema.client);
    await schema.expectViolation(
      ...requestStatement(uuidv7(), await newRequestChange(other.cardId), 'PENDING'),
      { code: FOREIGN_KEY_VIOLATION, constraint: 'card_deletion_requests_card_id_fkey' },
    );
    const { cardId } = await insertCard(schema.client);
    await schema.expectViolation(...requestStatement(cardId, uuidv7(), 'PENDING'), {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'card_deletion_requests_change_id_fkey',
    });
    await schema.expectViolation(
      ...requestStatement(cardId, await newRequestChange(cardId), 'REJECTED', uuidv7()),
      {
        code: FOREIGN_KEY_VIOLATION,
        constraint: 'card_deletion_requests_rejected_by_decision_id_fkey',
      },
    );
  });

  it.each([
    ['card_deletion_requests_card_id_fkey', 'cards'],
    ['card_deletion_requests_change_id_fkey', 'card_changes'],
    ['card_deletion_requests_rejected_by_decision_id_fkey', 'dispute_decisions'],
  ])(
    'declares %s as CASCADE, DEFERRABLE and INITIALLY DEFERRED against %s',
    async (name, target) => {
      const foreignKey = (await schema.constraints('card_deletion_requests')).find(
        (c) => c.name === name,
      );
      expect(foreignKey).toMatchObject({
        contype: 'f',
        referencesTable: target,
        deleteAction: 'c',
        deferrable: true,
        deferred: true,
      });
    },
  );

  it('has exactly those three foreign keys', async () => {
    const names = (await schema.constraints('card_deletion_requests'))
      .filter((c) => c.contype === 'f')
      .map((c) => c.name);
    expect(names.sort()).toEqual([
      'card_deletion_requests_card_id_fkey',
      'card_deletion_requests_change_id_fkey',
      'card_deletion_requests_rejected_by_decision_id_fkey',
    ]);
  });

  it('commits a request inserted before its change, in one transaction', async () => {
    const { cardId } = await insertCard(schema.client);
    const requestId = uuidv7();
    const changeId = uuidv7();
    await inTransaction(async () => {
      await schema.client.query(INSERT_REQUEST, [requestId, cardId, changeId, 'PENDING', null]);
      await insertCardChange(schema.client, {
        id: changeId,
        cardId,
        changeType: 'DELETION_REQUESTED',
      });
      await schema.client.query('COMMIT');
    });
    expect(
      await scalar('SELECT change_id FROM card_deletion_requests WHERE id = $1', [requestId]),
    ).toBe(changeId);
  });

  it('rejects at COMMIT, and rolls the whole transaction back, when the change never comes', async () => {
    const { cardId } = await insertCard(schema.client);
    await inTransaction(async () => {
      await schema.client.query(...requestStatement(cardId, uuidv7(), 'PENDING'));
      await schema.expectViolation('COMMIT', [], {
        code: FOREIGN_KEY_VIOLATION,
        constraint: 'card_deletion_requests_change_id_fkey',
      });
    });
    expect(
      await scalar('SELECT count(*) FROM card_deletion_requests WHERE card_id = $1', [cardId]),
    ).toBe('0');
  });

  it('deletes the request with its card', async () => {
    const { cardId } = await insertCardDeletionRequest(schema.client);
    await schema.client.query('DELETE FROM cards WHERE id = $1', [cardId]);
    expect(await scalar('SELECT count(*) FROM card_deletion_requests', [])).toBe('0');
  });
});

// ---------------------------------------------------------------------------------------------
// Notification
// ---------------------------------------------------------------------------------------------

const INSERT_NOTIFICATION = `INSERT INTO notifications (id, recipient_user_id, actor_user_id, event_type,
  card_id, card_change_id, dispute_case_id, dedupe_key) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`;

function notificationStatement(
  cardId: string,
  recipientUserId: string,
  actorUserId: string | null,
  dedupeKey = `key-${uuidv7()}`,
  links: { cardChangeId?: string | null; disputeCaseId?: string | null } = {},
): Statement {
  return [
    INSERT_NOTIFICATION,
    [
      uuidv7(),
      recipientUserId,
      actorUserId,
      'ASSIGNED',
      cardId,
      links.cardChangeId ?? null,
      links.disputeCaseId ?? null,
      dedupeKey,
    ],
  ];
}

describe('Notification.recipientUserId is never the actor (ERD §2.7)', () => {
  it('rejects a notification to its own actor', async () => {
    const { cardId } = await insertCard(schema.client);
    const userId = await insertUser(schema.client);
    await schema.expectViolation(...notificationStatement(cardId, userId, userId), {
      code: CHECK_VIOLATION,
      constraint: 'notifications_recipient_user_id_not_actor',
    });
    expect(await scalar('SELECT count(*) FROM notifications', [])).toBe('0');
  });

  it('accepts a notification to another user than the actor', async () => {
    const { cardId } = await insertCard(schema.client);
    await accepts(
      notificationStatement(
        cardId,
        await insertUser(schema.client),
        await insertUser(schema.client),
      ),
    );
  });

  it('accepts a system notification with no actor', async () => {
    const { cardId } = await insertCard(schema.client);
    await accepts(notificationStatement(cardId, await insertUser(schema.client), null));
    expect(await scalar('SELECT count(*) FROM notifications WHERE actor_user_id IS NULL', [])).toBe(
      '1',
    );
  });

  it('rejects making the actor the recipient later, and accepts clearing the actor', async () => {
    const { notificationId } = await insertNotification(schema.client);
    await schema.expectViolation(
      'UPDATE notifications SET actor_user_id = recipient_user_id WHERE id = $1',
      [notificationId],
      { code: CHECK_VIOLATION, constraint: 'notifications_recipient_user_id_not_actor' },
    );
    const result = await schema.client.query(
      'UPDATE notifications SET actor_user_id = NULL WHERE id = $1',
      [notificationId],
    );
    expect(result.rowCount).toBe(1);
  });

  it('lists the check among the checks of the table', async () => {
    expect(await checkNames('notifications')).toEqual([
      'notifications_recipient_user_id_not_actor',
    ]);
  });
});

describe('Notification (recipientUserId, dedupeKey) is unique (ERD §5.2)', () => {
  it('rejects a second notification with the same key for one recipient', async () => {
    const first = await insertNotification(schema.client, { dedupeKey: 'ASSIGNED:source-1' });
    const other = await insertCard(schema.client);
    await schema.expectViolation(
      ...notificationStatement(other.cardId, first.recipientUserId, null, 'ASSIGNED:source-1'),
      {
        code: UNIQUE_VIOLATION,
        constraint: 'notifications_recipient_user_id_dedupe_key_key',
      },
    );
  });

  it('accepts the same key for another recipient, and another key for the same recipient', async () => {
    const first = await insertNotification(schema.client, { dedupeKey: 'ASSIGNED:source-1' });
    await accepts(
      notificationStatement(
        first.cardId,
        await insertUser(schema.client),
        null,
        'ASSIGNED:source-1',
      ),
    );
    await accepts(
      notificationStatement(first.cardId, first.recipientUserId, null, 'ASSIGNED:source-2'),
    );
  });

  it('is a unique index on recipient_user_id and dedupe_key', async () => {
    const index = (await schema.indexes('notifications')).find(
      (i) => i.name === 'notifications_recipient_user_id_dedupe_key_key',
    );
    expect(index).toMatchObject({
      unique: true,
      primary: false,
      keys: ['recipient_user_id', 'dedupe_key'],
      predicate: null,
    });
  });
});

describe('Notification foreign keys (ERD §5.1, §3.6 items 56-58, §3.7 items 82-83)', () => {
  it.each([
    ['notifications_card_id_fkey', 'cards'],
    ['notifications_card_change_id_fkey', 'card_changes'],
    ['notifications_dispute_case_id_fkey', 'dispute_cases'],
  ])(
    'declares %s as CASCADE, DEFERRABLE and INITIALLY DEFERRED against %s',
    async (name, target) => {
      const foreignKey = (await schema.constraints('notifications')).find((c) => c.name === name);
      expect(foreignKey).toMatchObject({
        contype: 'f',
        referencesTable: target,
        deleteAction: 'c',
        deferrable: true,
        deferred: true,
      });
    },
  );

  it('declares the two foreign keys to users as RESTRICT and not deferrable, and nothing else', async () => {
    const foreignKeys = (await schema.constraints('notifications'))
      .filter((c) => c.contype === 'f')
      .map(
        (c) =>
          `${c.name} -> ${String(c.referencesTable)} ${String(c.deleteAction)} ${String(c.deferrable)}`,
      );
    expect(foreignKeys.sort()).toEqual([
      'notifications_actor_user_id_fkey -> users r false',
      'notifications_card_change_id_fkey -> card_changes c true',
      'notifications_card_id_fkey -> cards c true',
      'notifications_dispute_case_id_fkey -> dispute_cases c true',
      'notifications_recipient_user_id_fkey -> users r false',
    ]);
  });

  it('accepts a notification with a change and a case, and with neither', async () => {
    const { cardId, changeId } = await insertCard(schema.client);
    const { caseId } = await insertDisputeCase(schema.client, { cardId });
    const recipient = await insertUser(schema.client);
    await accepts(
      notificationStatement(cardId, recipient, null, undefined, {
        cardChangeId: changeId,
        disputeCaseId: caseId,
      }),
    );
    await accepts(notificationStatement(cardId, recipient, null));
  });

  it('rejects a recipient, an actor, a card, a change and a case that do not exist', async () => {
    const { cardId } = await insertCard(schema.client);
    const user = await insertUser(schema.client);
    await schema.expectViolation(...notificationStatement(cardId, uuidv7(), null), {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'notifications_recipient_user_id_fkey',
    });
    await schema.expectViolation(...notificationStatement(cardId, user, uuidv7()), {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'notifications_actor_user_id_fkey',
    });
    await schema.expectViolation(...notificationStatement(uuidv7(), user, null), {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'notifications_card_id_fkey',
    });
    await schema.expectViolation(
      ...notificationStatement(cardId, user, null, undefined, { cardChangeId: uuidv7() }),
      { code: FOREIGN_KEY_VIOLATION, constraint: 'notifications_card_change_id_fkey' },
    );
    await schema.expectViolation(
      ...notificationStatement(cardId, user, null, undefined, { disputeCaseId: uuidv7() }),
      { code: FOREIGN_KEY_VIOLATION, constraint: 'notifications_dispute_case_id_fkey' },
    );
  });

  it('rejects deleting the recipient or the actor of a notification (RESTRICT)', async () => {
    const recipientUserId = await insertUser(schema.client);
    const actorUserId = await insertUser(schema.client);
    await insertNotification(schema.client, { recipientUserId, actorUserId });
    await schema.expectViolation('DELETE FROM users WHERE id = $1', [recipientUserId], {
      code: RESTRICT_VIOLATION,
      constraint: 'notifications_recipient_user_id_fkey',
    });
    await schema.expectViolation('DELETE FROM users WHERE id = $1', [actorUserId], {
      code: RESTRICT_VIOLATION,
      constraint: 'notifications_actor_user_id_fkey',
    });
  });

  it('commits a notification inserted before its change, in one transaction', async () => {
    const { cardId } = await insertCard(schema.client);
    const changeId = uuidv7();
    const recipient = await insertUser(schema.client);
    await inTransaction(async () => {
      await schema.client.query(
        ...notificationStatement(cardId, recipient, null, undefined, { cardChangeId: changeId }),
      );
      await insertCardChange(schema.client, { id: changeId, cardId });
      await schema.client.query('COMMIT');
    });
    expect(
      await scalar('SELECT card_change_id FROM notifications WHERE recipient_user_id = $1', [
        recipient,
      ]),
    ).toBe(changeId);
  });

  it('commits a notification inserted before its case, in one transaction', async () => {
    const { cardId } = await insertCard(schema.client);
    const caseId = uuidv7();
    const recipient = await insertUser(schema.client);
    await inTransaction(async () => {
      await schema.client.query(
        ...notificationStatement(cardId, recipient, null, undefined, { disputeCaseId: caseId }),
      );
      await insertDisputeCase(schema.client, { id: caseId, cardId });
      await schema.client.query('COMMIT');
    });
    expect(
      await scalar('SELECT dispute_case_id FROM notifications WHERE recipient_user_id = $1', [
        recipient,
      ]),
    ).toBe(caseId);
  });

  it('rejects at COMMIT, and rolls the whole transaction back, when the change never comes', async () => {
    const { cardId } = await insertCard(schema.client);
    const recipient = await insertUser(schema.client);
    await inTransaction(async () => {
      await schema.client.query(
        ...notificationStatement(cardId, recipient, null, undefined, { cardChangeId: uuidv7() }),
      );
      await schema.expectViolation('COMMIT', [], {
        code: FOREIGN_KEY_VIOLATION,
        constraint: 'notifications_card_change_id_fkey',
      });
    });
    expect(await scalar('SELECT count(*) FROM notifications', [])).toBe('0');
  });

  it('deletes the notifications with their card and keeps the users', async () => {
    const { notificationId, recipientUserId, cardId } = await insertNotification(schema.client);
    await schema.client.query('DELETE FROM cards WHERE id = $1', [cardId]);
    expect(await scalar('SELECT count(*) FROM notifications WHERE id = $1', [notificationId])).toBe(
      '0',
    );
    expect(await scalar('SELECT count(*) FROM users WHERE id = $1', [recipientUserId])).toBe('1');
  });
});

// ---------------------------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------------------------

describe('Enums (ERD §2.8)', () => {
  it('DeletionRequestStatus has its values in order', async () => {
    expect(await schema.enumValues('deletion_request_status')).toEqual([
      'PENDING',
      'REJECTED',
      'PURGE_AUTHORIZED',
    ]);
  });

  it('NotificationEvent has its values in order', async () => {
    expect(await schema.enumValues('notification_event')).toEqual([
      'ASSIGNED',
      'SUBMITTED_FOR_REVIEW',
      'REVISION_REQUESTED',
      'APPROVED',
      'CARD_INFO_CHANGED',
      'CARD_CANCELLED',
      'CONFLICT_WARNING',
      'CONFLICT_DETECTED',
      'MANUAL_DISPUTE_SUBMITTED',
      'DISPUTE_RESOLVED',
    ]);
  });

  it('rejects a status and an event that are not in the enums', async () => {
    const { cardId } = await insertCard(schema.client);
    await expect(
      schema.client.query(...requestStatement(cardId, await newRequestChange(cardId), 'COMPLETED')),
    ).rejects.toThrow(/invalid input value for enum deletion_request_status/);
    await expect(
      schema.client.query(INSERT_NOTIFICATION, [
        uuidv7(),
        await insertUser(schema.client),
        null,
        'MENTIONED',
        cardId,
        null,
        null,
        'key',
      ]),
    ).rejects.toThrow(/invalid input value for enum notification_event/);
  });
});
