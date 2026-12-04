// Reconciliation (System Design §4.3, §4.8.4; V-17 horizon), in this process: the caller's stored
// receipt, or a NOT_APPLIED tombstone that fences the ID against any later command; another
// actor's receipt stays hidden; `resultRef` follows the actor's current read authority; and the
// route's validation, session, limit and log rules. The fence against an in-flight transaction of
// another API process is proven in operations-cross-process.e2e-spec.ts.
import { randomFillSync } from 'node:crypto';
import {
  type ErrorCode,
  errorEnvelopeSchema,
  type OperationReceipt,
  operationReceiptSchema,
  successEnvelopeSchema,
} from '@workaholyx/contracts';
import { Client } from 'pg';
import type { Response } from 'supertest';
import { createUuidV7Generator, uuidv7 } from '../../src/common/ids/uuidv7';
import {
  type Account,
  account,
  api,
  cookie,
  expectError,
  expectFields,
  expectLimited,
  logged,
  logMark,
  setupAccountsApp,
  testDb,
  verifiedAccount,
  WARN,
  INFO,
} from '../support/accounts-app';
import {
  insertCard,
  insertOperationReceipt,
  insertOrganizationMembership,
  insertUser,
  insertWorkspaceMembership,
} from '../support/fixtures';
import {
  OperationsTestModule,
  TEST_COMMAND_TYPE,
  testCommandPath,
} from '../support/operations-app';

setupAccountsApp({ imports: [OperationsTestModule] });

const receiptEnvelope = successEnvelopeSchema(operationReceiptSchema);
const RECONCILE_LIMIT = 120;
const WINDOW_SECONDS = 3600;
const LOG_FIELDS = ['event', 'level', 'msg', 'operationId', 'pid', 'requestId', 'service', 'time'];

let client: Client;
let user: Account;

beforeAll(async () => {
  client = new Client({ connectionString: testDb().url, application_name: 'workaholyx-reconcile' });
  await client.connect();
  user = await verifiedAccount();
});

afterAll(async () => {
  await client.end();
});

const reconcile = (token: string, operationId: string) =>
  api().post(`/operations/${operationId}/reconcile`).set('Cookie', cookie(token));

const command = (token: string, cardId: string, body: Record<string, unknown>) =>
  api().post(testCommandPath(cardId)).set('Cookie', cookie(token)).send(body);

/** The receipt of a 200 answer, checked against the strict contract model. */
function expectReceipt(response: Response): OperationReceipt {
  expect(response.status).toBe(200);
  const envelope = receiptEnvelope.parse(response.body);
  expect(envelope).toMatchObject({ errors: null, code: 'OK', status: 200 });
  return envelope.data;
}

function expectMessage(response: Response, code: ErrorCode, status: number, message: string): void {
  expectError(response, code, status);
  expect(errorEnvelopeSchema.parse(response.body).errors).toEqual([{ code, field: null, message }]);
}

/**
 * Every committed row with this operation ID, every column, and the row version `xmin`: any
 * write, even one that stores the same values, gives it a new one.
 */
async function receiptsOf(operationId: string): Promise<Record<string, unknown>[]> {
  const { rows } = await client.query<Record<string, unknown>>(
    'SELECT *, xmin::text AS xmin FROM operation_receipts WHERE id = $1',
    [operationId],
  );
  return rows;
}

async function receiptCountOf(actorUserId: string): Promise<number> {
  const { rows } = await client.query<{ count: string }>(
    'SELECT count(*) FROM operation_receipts WHERE actor_user_id = $1',
    [actorUserId],
  );
  return Number(rows[0]?.count);
}

async function versionOf(cardId: string): Promise<number> {
  const { rows } = await client.query<{ version: string }>(
    'SELECT version FROM cards WHERE id = $1',
    [cardId],
  );
  return Number(rows[0]?.version);
}

/**
 * A fixture card in its own workspace, in which `userId` holds an effective MEMBER episode, so
 * the user may read it. Returns the card and that workspace episode.
 */
async function memberCard(userId: string): Promise<{ cardId: string; episodeId: string }> {
  const { cardId } = await insertCard(client);
  const { rows } = await client.query<{ workspace_id: string }>(
    'SELECT workspace_id FROM cards WHERE id = $1',
    [cardId],
  );
  const episodeId = await insertWorkspaceMembership(client, {
    userId,
    workspaceId: rows[0]?.workspace_id,
  });
  return { cardId, episodeId };
}

/** A UUIDv7 issued `offsetMs` from now. */
const idIssued = (offsetMs: number): string =>
  createUuidV7Generator({
    now: () => Date.now() + offsetMs,
    randomBytes: (target) => {
      randomFillSync(target);
    },
  })();

const NOT_APPLIED_MESSAGE = 'Operation not applied; send it again with a new operation ID';
const REUSED_MESSAGE = 'Operation ID already used for another request';

describe('an operation ID with no receipt', () => {
  it('commits one NOT_APPLIED tombstone of the caller and answers it', async () => {
    const operationId = uuidv7();

    const receipt = expectReceipt(await reconcile(user.token, operationId));

    const rows = await receiptsOf(operationId);
    expect(rows).toEqual([
      {
        id: operationId,
        actor_user_id: user.userId,
        command_type: 'operation.reconcile',
        payload_hash: Buffer.alloc(0),
        target_type: null,
        target_id: null,
        card_id: null,
        status: 'NOT_APPLIED',
        outcome_code: 'NOT_APPLIED',
        result_ref: null,
        created_at: expect.any(Date) as Date,
        xmin: expect.any(String) as string,
      },
    ]);
    expect(receipt).toEqual({
      operationId,
      status: 'NOT_APPLIED',
      outcomeCode: 'NOT_APPLIED',
      resultRef: null,
      registeredAt: (rows[0]?.created_at as Date).toISOString(),
    });
  });

  it('answers the same tombstone again and writes nothing', async () => {
    const operationId = uuidv7();
    const first = expectReceipt(await reconcile(user.token, operationId));
    const stored = await receiptsOf(operationId);

    expect(expectReceipt(await reconcile(user.token, operationId))).toEqual(first);

    expect(await receiptsOf(operationId)).toEqual(stored);
  });
});

describe('a command that meets a tombstone', () => {
  it('answers OPERATION_NOT_APPLIED and does no work', async () => {
    const { cardId } = await insertCard(client);
    const operationId = uuidv7();
    expectReceipt(await reconcile(user.token, operationId));
    const stored = await receiptsOf(operationId);

    expectMessage(
      await command(user.token, cardId, { operationId, note: 'any payload' }),
      'OPERATION_NOT_APPLIED',
      409,
      NOT_APPLIED_MESSAGE,
    );

    expect(await versionOf(cardId)).toBe(0);
    expect(await receiptsOf(operationId)).toEqual(stored);
  });

  it("refuses another actor's command with OPERATION_ID_REUSED and does no work", async () => {
    const { cardId } = await insertCard(client);
    const other = await verifiedAccount();
    const operationId = uuidv7();
    expectReceipt(await reconcile(user.token, operationId));
    const stored = await receiptsOf(operationId);

    expectMessage(
      await command(other.token, cardId, { operationId }),
      'OPERATION_ID_REUSED',
      409,
      REUSED_MESSAGE,
    );

    expect(await versionOf(cardId)).toBe(0);
    expect(await receiptsOf(operationId)).toEqual(stored);
  });
});

describe("the caller's stored receipt", () => {
  it('answers an APPLIED receipt with its result and writes nothing', async () => {
    const { cardId } = await memberCard(user.userId);
    const operationId = uuidv7();
    expect((await command(user.token, cardId, { operationId })).status).toBe(200);
    const stored = await receiptsOf(operationId);

    expect(expectReceipt(await reconcile(user.token, operationId))).toEqual({
      operationId,
      status: 'APPLIED',
      outcomeCode: 'OK',
      resultRef: { cardId, version: 1 },
      registeredAt: (stored[0]?.created_at as Date).toISOString(),
    });

    expect(await receiptsOf(operationId)).toEqual(stored);
    expect(await versionOf(cardId)).toBe(1);
  });

  it('answers a REJECTED receipt with its code and writes nothing', async () => {
    const { cardId } = await memberCard(user.userId);
    const operationId = uuidv7();
    expectError(await command(user.token, cardId, { operationId, refuse: true }), 'FORBIDDEN', 403);
    const stored = await receiptsOf(operationId);

    expect(expectReceipt(await reconcile(user.token, operationId))).toEqual({
      operationId,
      status: 'REJECTED',
      outcomeCode: 'FORBIDDEN',
      resultRef: null,
      registeredAt: (stored[0]?.created_at as Date).toISOString(),
    });

    expect(await receiptsOf(operationId)).toEqual(stored);
  });

  it('answers a receipt older than the horizon', async () => {
    const operationId = idIssued(-25 * 3_600_000);
    await insertOperationReceipt(client, {
      id: operationId,
      actorUserId: user.userId,
      commandType: TEST_COMMAND_TYPE,
      status: 'REJECTED',
      outcomeCode: 'FORBIDDEN',
    });
    const stored = await receiptsOf(operationId);

    expect(expectReceipt(await reconcile(user.token, operationId))).toMatchObject({
      operationId,
      status: 'REJECTED',
      outcomeCode: 'FORBIDDEN',
      resultRef: null,
    });

    expect(await receiptsOf(operationId)).toEqual(stored);
  });
});

describe("another actor's receipt", () => {
  it.each([
    ['an APPLIED receipt', 'APPLIED', 'OK'],
    ['a tombstone', 'NOT_APPLIED', 'NOT_APPLIED'],
  ] as const)('answers %s with NOT_FOUND and writes nothing', async (_case, status, code) => {
    const operationId = uuidv7();
    await insertOperationReceipt(client, {
      id: operationId,
      actorUserId: await insertUser(client),
      status,
      outcomeCode: code,
    });
    const stored = await receiptsOf(operationId);

    expectError(await reconcile(user.token, operationId), 'NOT_FOUND', 404);

    expect(await receiptsOf(operationId)).toEqual(stored);
  });
});

describe('the result reference (System Design §4.3)', () => {
  // The read policy answers NOT_FOUND for an ended episode and FORBIDDEN for a DEACTIVATED one;
  // both hide the reference. The DEACTIVATED organization episode is an OWNER one, so the
  // Organization Owner's read cannot make up for the status.
  it.each([
    [
      'the workspace episode ended',
      `UPDATE workspace_memberships
          SET status = 'ENDED', end_reason = 'REMOVED', ended_at = now(), updated_at = now()
        WHERE id = $1`,
    ],
    [
      'the workspace episode was deactivated',
      `UPDATE workspace_memberships
          SET status = 'DEACTIVATED', deactivated_at = now(), updated_at = now()
        WHERE id = $1`,
    ],
    [
      'the organization episode was deactivated',
      `UPDATE organization_memberships
          SET role = 'OWNER', status = 'DEACTIVATED', deactivated_at = now()
        WHERE id = (SELECT organization_membership_id FROM workspace_memberships WHERE id = $1)`,
    ],
  ])(
    "is shown while the actor may read the card's workspace and hidden after %s",
    async (_case, change) => {
      const { cardId, episodeId } = await memberCard(user.userId);
      const operationId = uuidv7();
      expect((await command(user.token, cardId, { operationId })).status).toBe(200);
      const before = expectReceipt(await reconcile(user.token, operationId));
      expect(before.resultRef).toEqual({ cardId, version: 1 });

      await client.query(change, [episodeId]);

      expect(expectReceipt(await reconcile(user.token, operationId))).toEqual({
        ...before,
        resultRef: null,
      });
    },
  );

  it('is shown to an active Organization Owner with no workspace episode', async () => {
    const { cardId } = await insertCard(client);
    const { rows } = await client.query<{ organization_id: string }>(
      'SELECT w.organization_id FROM cards c JOIN workspaces w ON w.id = c.workspace_id WHERE c.id = $1',
      [cardId],
    );
    await insertOrganizationMembership(client, {
      organizationId: rows[0]?.organization_id,
      userId: user.userId,
      role: 'OWNER',
    });
    const operationId = uuidv7();
    expect((await command(user.token, cardId, { operationId })).status).toBe(200);

    expect(expectReceipt(await reconcile(user.token, operationId)).resultRef).toEqual({
      cardId,
      version: 1,
    });
  });

  it('is hidden for a receipt that names no card', async () => {
    const operationId = uuidv7();
    await insertOperationReceipt(client, {
      id: operationId,
      actorUserId: user.userId,
      outcomeCode: 'OK',
      resultRef: JSON.stringify({ version: 1 }),
    });

    expect(expectReceipt(await reconcile(user.token, operationId))).toMatchObject({
      status: 'APPLIED',
      outcomeCode: 'OK',
      resultRef: null,
    });
  });

  it('is hidden after the card row is deleted', async () => {
    const { cardId } = await memberCard(user.userId);
    const operationId = uuidv7();
    expect((await command(user.token, cardId, { operationId })).status).toBe(200);
    const before = expectReceipt(await reconcile(user.token, operationId));
    expect(before.resultRef).toEqual({ cardId, version: 1 });

    await client.query('DELETE FROM card_changes WHERE card_id = $1', [cardId]);
    await client.query('DELETE FROM cards WHERE id = $1', [cardId]);

    expect(expectReceipt(await reconcile(user.token, operationId))).toEqual({
      ...before,
      resultRef: null,
    });
  });
});

// A reconciliation that wrote nothing would not fence the ID: a command issued with it could
// still commit later, once its time is inside the horizon or while it was already in flight.
describe('an ID outside the horizon (V-17)', () => {
  it.each([
    ['more than 24 hours old', -24 * 3_600_000 - 60_000],
    ['more than 10 minutes ahead', 10 * 60_000 + 60_000],
  ])('issued %s with no receipt gets a tombstone like any other', async (_case, offset) => {
    const operationId = idIssued(offset);

    expect(expectReceipt(await reconcile(user.token, operationId))).toMatchObject({
      operationId,
      status: 'NOT_APPLIED',
      outcomeCode: 'NOT_APPLIED',
      resultRef: null,
    });

    expect(await receiptsOf(operationId)).toEqual([
      expect.objectContaining({ actor_user_id: user.userId, status: 'NOT_APPLIED' }),
    ]);
  });
});

describe('the route', () => {
  it.each([
    ['not a UUID', 'not-a-uuid'],
    ['an uppercase UUIDv7', uuidv7().toUpperCase()],
    ['a UUIDv4', '0190a5f2-7c3b-4d4e-8f00-000000000001'],
  ])('answers an operation ID that is %s with VALIDATION_ERROR on its path', async (_case, id) => {
    const before = await receiptCountOf(user.userId);
    expectFields(await reconcile(user.token, id), ['params.operationId']);
    expect(await receiptCountOf(user.userId)).toBe(before);
  });

  it('needs a session and a verified email address', async () => {
    const operationId = uuidv7();
    expectError(await api().post(`/operations/${operationId}/reconcile`), 'UNAUTHENTICATED', 401);
    const unverified = await account();
    expectError(await reconcile(unverified.token, operationId), 'EMAIL_NOT_VERIFIED', 403);
    expect(await receiptsOf(operationId)).toEqual([]);
  });

  it(`allows ${String(RECONCILE_LIMIT)} reconciliations per account an hour, then answers 429`, async () => {
    const caller = await verifiedAccount();
    for (let sent = 0; sent < RECONCILE_LIMIT; sent += 1) {
      expect((await reconcile(caller.token, uuidv7())).status).toBe(200);
    }
    const operationId = uuidv7();

    expectLimited(await reconcile(caller.token, operationId), WINDOW_SECONDS);

    expect(await receiptsOf(operationId)).toEqual([]);
    // The limit is per account: another account is not limited.
    expect((await reconcile(user.token, uuidv7())).status).toBe(200);
  });

  it('logs the operation ID, the user ID and the status or the refusal code only', async () => {
    const operationId = uuidv7();
    const foreignId = uuidv7();
    await insertOperationReceipt(client, {
      id: foreignId,
      actorUserId: await insertUser(client),
      outcomeCode: 'OK',
    });
    const mark = logMark();

    expectReceipt(await reconcile(user.token, operationId));
    expectError(await reconcile(user.token, foreignId), 'NOT_FOUND', 404);

    const lines = logged('operation.reconcile', mark);
    expect(lines).toEqual([
      expect.objectContaining({
        level: INFO,
        operationId,
        userId: user.userId,
        status: 'NOT_APPLIED',
      }),
      expect.objectContaining({
        level: WARN,
        operationId: foreignId,
        userId: user.userId,
        outcome: 'NOT_FOUND',
      }),
    ]);
    expect(lines.map((line) => Object.keys(line).sort())).toEqual([
      [...LOG_FIELDS, 'status', 'userId'].sort(),
      [...LOG_FIELDS, 'outcome', 'userId'].sort(),
    ]);
  });
});
