// The reconciliation fence and the lost response from another API process (System Design §4.8.4;
// §9.2 V-17, and the lost-response clause of V-04, also with a real card command). The test
// command runs in this process, where
// its transaction can be held before COMMIT; the reconciliation goes to the built API started as
// a separate process on the same database (api-process.ts). Its insert is shown waiting in
// PostgreSQL on the held transaction, and the committed rows are read afterwards.
import {
  operationReceiptSchema,
  type OperationReceipt,
  successEnvelopeSchema,
} from '@workaholyx/contracts';
import { Client } from 'pg';
import request, { type Response } from 'supertest';
import { z } from 'zod';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import {
  type Account,
  api,
  cookie,
  expectError,
  idleInTransactionPid,
  lockWaiterPid,
  setupAccountsApp,
  testDb,
  useBarrier,
  useTransactionHooks,
  verifiedAccount,
} from '../support/accounts-app';
import {
  API_PROCESS_APPLICATION_NAME,
  type ApiProcess,
  BUILD_AND_START_TIMEOUT_MS,
  buildApi,
  startApiProcess,
} from '../support/api-process';
import { waitUntilBlocked } from '../support/barrier';
import {
  cardContextRef,
  insertBoard,
  insertCard,
  insertWorkspace,
  insertWorkspaceMembership,
} from '../support/fixtures';
import {
  OperationsTestModule,
  TEST_COMMAND_TYPE,
  testCommandPath,
} from '../support/operations-app';

setupAccountsApp({ imports: [OperationsTestModule] });

const receiptEnvelope = successEnvelopeSchema(operationReceiptSchema);
const resultEnvelope = successEnvelopeSchema(
  z.strictObject({ cardId: z.uuid(), version: z.number().int() }),
);

let child: ApiProcess | undefined;
/** The build and start, kept so that afterAll stops a process that started after its hook timed out. */
let starting: Promise<ApiProcess> | undefined;
let client: Client;
let user: Account;

beforeAll(async () => {
  client = new Client({ connectionString: testDb().url, application_name: 'workaholyx-fence' });
  await client.connect();
  user = await verifiedAccount();
  starting = buildApi().then(() => startApiProcess(testDb().url));
  child = await starting;
  // Its first request is slower; none of the tests may spend that time inside a held transaction,
  // which Prisma rolls back after 5 s.
  expectReceipt(await reconcileThere(user.token, uuidv7()));
}, BUILD_AND_START_TIMEOUT_MS);

afterAll(async () => {
  try {
    // A start that failed has already failed beforeAll with its own output.
    const started = await starting?.catch(() => undefined);
    if (started !== undefined) {
      expect(await started.stop()).toBe(0);
      expect(await connectionsLeft()).toBe(0);
    }
  } finally {
    await client.end();
  }
}, BUILD_AND_START_TIMEOUT_MS);

/** The API process's backends on this worker's database, once none is left or after 5 s. */
async function connectionsLeft(): Promise<number> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const { rows } = await client.query<{ count: string }>(
      `SELECT count(*) FROM pg_stat_activity
        WHERE application_name = $1 AND datname = current_database()`,
      [API_PROCESS_APPLICATION_NAME],
    );
    const count = Number(rows[0]?.count);
    if (count === 0 || Date.now() > deadline) return count;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function apiProcess(): ApiProcess {
  if (child === undefined) throw new Error('The API process was not started.');
  return child;
}

/** A reconciliation sent to the other API process. */
const reconcileThere = (token: string, operationId: string) =>
  request(apiProcess().url)
    .post(`/operations/${operationId}/reconcile`)
    .set('Cookie', cookie(token));

/** The test command, in this process. */
const command = (token: string, cardId: string, operationId: string) =>
  api().post(testCommandPath(cardId)).set('Cookie', cookie(token)).send({ operationId });

function expectReceipt(response: Response): OperationReceipt {
  expect(response.status).toBe(200);
  return receiptEnvelope.parse(response.body).data;
}

function expectResult(response: Response, cardId: string, version: number): void {
  expect(response.status).toBe(200);
  expect(resultEnvelope.parse(response.body).data).toEqual({ cardId, version });
}

async function receiptsOf(operationId: string): Promise<Record<string, unknown>[]> {
  const { rows } = await client.query<Record<string, unknown>>(
    'SELECT * FROM operation_receipts WHERE id = $1',
    [operationId],
  );
  return rows;
}

async function versionOf(cardId: string): Promise<number> {
  const { rows } = await client.query<{ version: string }>(
    'SELECT version FROM cards WHERE id = $1',
    [cardId],
  );
  return Number(rows[0]?.version);
}

/** The connection name and statement of backend `pid`. */
async function activityOf(pid: number): Promise<{ application_name: string; query: string }> {
  const { rows } = await client.query<{ application_name: string; query: string }>(
    'SELECT application_name, query FROM pg_stat_activity WHERE pid = $1',
    [pid],
  );
  return rows[0] ?? { application_name: '', query: '' };
}

/** A fixture card whose workspace `userId` may read, so its result reference is shown. */
async function memberCard(userId: string): Promise<string> {
  const { cardId } = await insertCard(client);
  const { rows } = await client.query<{ workspace_id: string }>(
    'SELECT workspace_id FROM cards WHERE id = $1',
    [cardId],
  );
  await insertWorkspaceMembership(client, { userId, workspaceId: rows[0]?.workspace_id });
  return cardId;
}

/**
 * Starts the reconciliation in the other process while this process's transaction `holderPid`
 * is open, and returns once PostgreSQL shows its receipt insert waiting on that transaction.
 * The answer is wrapped: awaiting a bare promise here would wait for the held transaction too.
 */
async function reconcileWaitingOn(
  holderPid: number,
  operationId: string,
): Promise<{ readonly answer: Promise<Response> }> {
  const reconciliation = reconcileThere(user.token, operationId).then((response) => response);
  const waiterPid = await lockWaiterPid();
  const wait = await waitUntilBlocked(testDb().prisma, waiterPid);
  expect(wait.blockingPids).toEqual([holderPid]);
  expect(await activityOf(waiterPid)).toEqual({
    application_name: API_PROCESS_APPLICATION_NAME,
    query: expect.stringContaining('INSERT INTO operation_receipts') as string,
  });
  return { answer: reconciliation };
}

describe('the reconciliation fence (V-17)', () => {
  it('answers the outcome of an in-flight command that then commits, never NOT_APPLIED', async () => {
    const cardId = await memberCard(user.userId);
    const operationId = uuidv7();
    const barrier = useBarrier();
    const held = barrier.checkpoint('the command before COMMIT', 'beforeCommit', {
      label: TEST_COMMAND_TYPE,
    });

    const original = command(user.token, cardId, operationId).then((response) => response);
    await held.reached;
    const reconciliation = await reconcileWaitingOn(await idleInTransactionPid(), operationId);
    held.release();

    expectResult(await original, cardId, 1);
    const rows = await receiptsOf(operationId);
    expect(expectReceipt(await reconciliation.answer)).toEqual({
      operationId,
      status: 'APPLIED',
      outcomeCode: 'OK',
      resultRef: { cardId, version: 1 },
      registeredAt: (rows[0]?.created_at as Date).toISOString(),
    });
    expect(rows).toEqual([
      expect.objectContaining({ actor_user_id: user.userId, command_type: TEST_COMMAND_TYPE }),
    ]);
    expect(await versionOf(cardId)).toBe(1);
  });

  it('answers NOT_APPLIED when the in-flight command aborts, and the command can never apply', async () => {
    const cardId = await memberCard(user.userId);
    const operationId = uuidv7();
    // A controlled dependency in place of the barrier, whose release can only let it commit.
    const reached = Promise.withResolvers<undefined>();
    const abort = Promise.withResolvers<undefined>();
    let holderSeen = false;
    useTransactionHooks({
      beforeCommit: async (event) => {
        if (event.label !== TEST_COMMAND_TYPE || holderSeen) return;
        holderSeen = true;
        reached.resolve(undefined);
        await abort.promise;
        throw new Error('The held command rolls back on purpose.');
      },
    });

    const original = command(user.token, cardId, operationId).then((response) => response);
    await reached.promise;
    const reconciliation = await reconcileWaitingOn(await idleInTransactionPid(), operationId);
    abort.resolve(undefined);

    expectError(await original, 'INTERNAL_ERROR', 500);
    expect(expectReceipt(await reconciliation.answer)).toMatchObject({
      operationId,
      status: 'NOT_APPLIED',
      outcomeCode: 'NOT_APPLIED',
      resultRef: null,
    });
    const tombstone = await receiptsOf(operationId);
    expect(tombstone).toEqual([
      expect.objectContaining({ status: 'NOT_APPLIED', command_type: 'operation.reconcile' }),
    ]);

    // The original sent again, as a client retry would.
    expectError(await command(user.token, cardId, operationId), 'OPERATION_NOT_APPLIED', 409);
    expect(await versionOf(cardId)).toBe(0);
    expect(await receiptsOf(operationId)).toEqual(tombstone);
  });
});

describe('a lost response (V-04)', () => {
  it('is reconciled from the other process without running the command again', async () => {
    const cardId = await memberCard(user.userId);
    const operationId = uuidv7();
    // The response is discarded; only the committed row says what happened.
    await command(user.token, cardId, operationId);
    const rows = await receiptsOf(operationId);
    expect(rows).toEqual([
      expect.objectContaining({ status: 'APPLIED', result_ref: { cardId, version: 1 } }),
    ]);

    expect(expectReceipt(await reconcileThere(user.token, operationId))).toEqual({
      operationId,
      status: 'APPLIED',
      outcomeCode: 'OK',
      resultRef: { cardId, version: 1 },
      registeredAt: (rows[0]?.created_at as Date).toISOString(),
    });

    expect(await versionOf(cardId)).toBe(1);
    expect(await receiptsOf(operationId)).toEqual(rows);
  });

  it('of a real card command is reconciled from the other process with its outcome', async () => {
    // An effective Workspace Owner of an active workspace without review assigns the card to
    // themselves, creates it and starts it through the card routes of this process.
    const workspaceId = await insertWorkspace(client, {
      createdByUserId: user.userId,
      status: 'ACTIVE',
      activatedAt: new Date(),
      reviewRequired: false,
    });
    await insertWorkspaceMembership(client, { workspaceId, userId: user.userId, role: 'OWNER' });
    const boardId = await insertBoard(client, { workspaceId, createdByUserId: user.userId });
    const created = await api()
      .post(`/boards/${boardId}/cards`)
      .set('Cookie', cookie(user.token))
      .send({ operationId: uuidv7(), title: 'Card', assigneeUserId: user.userId });
    const cardId = (created.body as { data: { cardId: string } }).data.cardId;
    expectResult(created, cardId, 0);
    const operationId = uuidv7();
    // The response is discarded; only the committed rows say what happened.
    await api()
      .post(`/cards/${cardId}/start`)
      .set('Cookie', cookie(user.token))
      .send({
        operationId,
        expectedVersion: 0,
        contextRef: await cardContextRef(client, user.userId, cardId, { version: 0 }),
      });
    const rows = await receiptsOf(operationId);
    expect(rows).toEqual([
      expect.objectContaining({ command_type: 'card.start', status: 'APPLIED' }),
    ]);

    expect(expectReceipt(await reconcileThere(user.token, operationId))).toEqual({
      operationId,
      status: 'APPLIED',
      outcomeCode: 'OK',
      resultRef: { cardId, version: 1 },
      registeredAt: (rows[0]?.created_at as Date).toISOString(),
    });
    expect(await versionOf(cardId)).toBe(1);
    expect(await receiptsOf(operationId)).toEqual(rows);
    const { rows: changes } = await client.query<{ type: string }>(
      'SELECT change_type AS type FROM card_changes WHERE card_id = $1 ORDER BY sequence',
      [cardId],
    );
    expect(changes).toEqual([{ type: 'CREATED' }, { type: 'STARTED' }]);
  });

  it('a committed card.submit reconciled from the other process keeps one notification', async () => {
    // Review is required: the assignee submits, and the reviewer is the one to be told (FR-25).
    const workspaceId = await insertWorkspace(client, {
      createdByUserId: user.userId,
      status: 'ACTIVE',
      activatedAt: new Date(),
      reviewRequired: true,
    });
    await insertWorkspaceMembership(client, { workspaceId, userId: user.userId, role: 'OWNER' });
    const reviewerEpisode = await insertWorkspaceMembership(client, {
      workspaceId,
      reviewerEligible: true,
    });
    const { rows: reviewers } = await client.query<{ user_id: string }>(
      'SELECT user_id FROM workspace_memberships WHERE id = $1',
      [reviewerEpisode],
    );
    const reviewerUserId = reviewers[0]?.user_id;
    const boardId = await insertBoard(client, { workspaceId, createdByUserId: user.userId });
    const created = await api()
      .post(`/boards/${boardId}/cards`)
      .set('Cookie', cookie(user.token))
      .send({
        operationId: uuidv7(),
        title: 'Card',
        assigneeUserId: user.userId,
        reviewerUserId,
      });
    const cardId = (created.body as { data: { cardId: string } }).data.cardId;
    expectResult(created, cardId, 0);
    const send = async (name: string, body: { expectedVersion: number }) =>
      api()
        .post(`/cards/${cardId}/${name}`)
        .set('Cookie', cookie(user.token))
        .send({
          operationId: uuidv7(),
          contextRef: await cardContextRef(client, user.userId, cardId, {
            version: body.expectedVersion,
          }),
          ...body,
        });
    expectResult(await send('start', { expectedVersion: 0 }), cardId, 1);
    const operationId = uuidv7();
    // The same token goes with the repeat below: a repeat is the same request byte for byte.
    const submitBody = {
      operationId,
      expectedVersion: 1,
      contextRef: await cardContextRef(client, user.userId, cardId, { version: 1 }),
      workSummary: 'Done',
    };
    // The response is discarded; only the committed rows say what happened.
    await api().post(`/cards/${cardId}/submit`).set('Cookie', cookie(user.token)).send(submitBody);
    const submitted = async () => {
      const { rows } = await client.query<{ recipient: string; actor: string }>(
        `SELECT recipient_user_id AS recipient, actor_user_id AS actor FROM notifications
          WHERE card_id = $1 AND event_type = 'SUBMITTED_FOR_REVIEW'`,
        [cardId],
      );
      return rows;
    };
    expect(await submitted()).toEqual([{ recipient: reviewerUserId, actor: user.userId }]);

    expect(expectReceipt(await reconcileThere(user.token, operationId))).toMatchObject({
      operationId,
      status: 'APPLIED',
      resultRef: { cardId, version: 2 },
    });
    expect(await versionOf(cardId)).toBe(2);
    expect(await submitted()).toEqual([{ recipient: reviewerUserId, actor: user.userId }]);

    // The client that lost its answer may send the same operation again, to the other process:
    // that is what could write a second notification, not the reconciliation, which only reads.
    const again = await request(apiProcess().url)
      .post(`/cards/${cardId}/submit`)
      .set('Cookie', cookie(user.token))
      .send(submitBody);
    expectResult(again, cardId, 2);
    expect(await versionOf(cardId)).toBe(2);
    expect(await submitted()).toEqual([{ recipient: reviewerUserId, actor: user.userId }]);
  });
});

describe('the API process helper', () => {
  it('shows the output of an API process that fails to start', async () => {
    // Nothing listens on port 1, so the process exits at its database check.
    const unreachable = 'postgresql://fake-user:fake-password-not-secret@127.0.0.1:1/none';
    await expect(startApiProcess(unreachable)).rejects.toThrow(/"msg":"startup\.failed"/);
  });

  it('shows the output of a build that fails', async () => {
    // pnpm prints this on stdout, which the error's own message leaves out.
    await expect(buildApi('no-such-script')).rejects.toThrow(/Missing script: no-such-script/);
  });
});
