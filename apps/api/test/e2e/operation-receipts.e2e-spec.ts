// Operation receipts (System Design §4.3, §4.8.4; V-04 receipt part, V-17 horizon), proven with
// the test command of operations-app.ts on fixture cards: one operation ID gives one outcome,
// sequentially and under concurrency, a reused ID is refused, refusals are stored, rollbacks
// store nothing, and IDs outside the horizon never reach a transaction.
import { randomFillSync } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { errorEnvelopeSchema, successEnvelopeSchema } from '@workaholyx/contracts';
import { Client } from 'pg';
import request, { type Response } from 'supertest';
import { z } from 'zod';
import { AppModule } from '../../src/app.module';
import { AppConfig, parseEnvironment } from '../../src/common/config/config.module';
import { CONFIGURED_VALUES } from '../../src/common/config/configured-values';
import type { LockEvent } from '../../src/common/database/transaction';
import { configureApp } from '../../src/common/http/configure-app';
import { createUuidV7Generator, uuidv7 } from '../../src/common/ids/uuidv7';
import { ApiLogger, createJsonLogger } from '../../src/common/logging/logger.module';
import { payloadHash } from '../../src/modules/operations/receipts';
import {
  type Account,
  api,
  cookie,
  expectError,
  expectFields,
  idleInTransactionPid,
  linesSince,
  lockWaiterPid,
  logMark,
  PUBLIC_ORIGIN,
  setupAccountsApp,
  testDb,
  useBarrier,
  useTransactionHooks,
  verifiedAccount,
} from '../support/accounts-app';
import { waitUntilBlocked } from '../support/barrier';
import { insertCard, insertOperationReceipt, insertUser } from '../support/fixtures';
import {
  OperationsTestModule,
  TEST_COMMAND_TYPE,
  testCommandPath,
} from '../support/operations-app';

setupAccountsApp({ imports: [OperationsTestModule] });

const resultEnvelope = successEnvelopeSchema(
  z.strictObject({ cardId: z.uuid(), version: z.number().int() }),
);

let client: Client;
let user: Account;

beforeAll(async () => {
  client = new Client({ connectionString: testDb().url, application_name: 'workaholyx-receipts' });
  await client.connect();
  user = await verifiedAccount();
});

afterAll(async () => {
  await client.end();
});

type Body = Record<string, unknown>;

const send = (token: string, cardId: string, body: Body) =>
  api().post(testCommandPath(cardId)).set('Cookie', cookie(token)).send(body);

/** A fresh fixture card, in its own board, workspace and organization. */
async function card(): Promise<string> {
  return (await insertCard(client)).cardId;
}

async function versionOf(cardId: string): Promise<number> {
  const { rows } = await client.query<{ version: string }>(
    'SELECT version FROM cards WHERE id = $1',
    [cardId],
  );
  return Number(rows[0]?.version);
}

/** Every committed row with this operation ID, every column. */
async function receiptsOf(operationId: string): Promise<Record<string, unknown>[]> {
  const { rows } = await client.query<Record<string, unknown>>(
    'SELECT * FROM operation_receipts WHERE id = $1',
    [operationId],
  );
  return rows;
}

/** The modes of the locks backend `pid` holds on the receipt table itself. */
async function receiptTableLocks(pid: number): Promise<string[]> {
  const { rows } = await client.query<{ mode: string }>(
    `SELECT l.mode FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
      WHERE l.pid = $1 AND c.relname = 'operation_receipts' ORDER BY 1`,
    [pid],
  );
  return rows.map((row) => row.mode);
}

function expectResult(response: Response, cardId: string, version: number): void {
  expect(response.status).toBe(200);
  expect(resultEnvelope.parse(response.body)).toEqual({
    data: { cardId, version },
    errors: null,
    code: 'OK',
    status: 200,
  });
}

/** A UUIDv7 issued `offsetMs` from now. */
const idIssued = (offsetMs: number): string =>
  createUuidV7Generator({
    now: () => Date.now() + offsetMs,
    randomBytes: (target) => {
      randomFillSync(target);
    },
  })();

describe('a new operation ID', () => {
  it('commits one APPLIED receipt with IDs, versions and codes only, and advances the card once', async () => {
    const cardId = await card();
    const before = await versionOf(cardId);
    const note = `note ${uuidv7()}`;
    const body = { operationId: uuidv7(), note };

    expectResult(await send(user.token, cardId, body), cardId, before + 1);

    expect(await versionOf(cardId)).toBe(before + 1);
    const rows = await receiptsOf(body.operationId);
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row).toEqual({
      id: body.operationId,
      actor_user_id: user.userId,
      command_type: TEST_COMMAND_TYPE,
      payload_hash: payloadHash(TEST_COMMAND_TYPE, { cardId }, { note }),
      target_type: 'card',
      target_id: cardId,
      card_id: cardId,
      status: 'APPLIED',
      outcome_code: 'OK',
      result_ref: { cardId, version: before + 1 },
      created_at: expect.any(Date) as Date,
    });
    expect(JSON.stringify(row)).not.toContain(note);
  });
});

describe('a duplicate operation ID', () => {
  it('answers the stored outcome and does not run the work again', async () => {
    const cardId = await card();
    const body = { operationId: uuidv7(), note: 'same' };
    const first = await send(user.token, cardId, body);
    expectResult(first, cardId, 1);
    const stored = await receiptsOf(body.operationId);

    const second = await send(user.token, cardId, { note: 'same', operationId: body.operationId });

    expectResult(second, cardId, 1);
    expect(await versionOf(cardId)).toBe(1);
    expect(await receiptsOf(body.operationId)).toEqual(stored);
  });

  it('gives concurrent requests one outcome: the second waits, then answers the stored one (V-04)', async () => {
    const cardId = await card();
    const body = { operationId: uuidv7() };
    const barrier = useBarrier();
    const aOnCard = barrier.checkpoint('A holds the card row', 'afterLock', {
      label: TEST_COMMAND_TYPE,
      level: 'card',
    });
    const aBeforeCommit = barrier.checkpoint('A before COMMIT', 'beforeCommit', {
      label: TEST_COMMAND_TYPE,
    });
    const mark = logMark();

    const a = send(user.token, cardId, body).then((response) => response);
    await aOnCard.reached;
    const aPid = await idleInTransactionPid();
    // The receipt is registered after the card row is locked, never before (System Design §5.1).
    expect(await receiptTableLocks(aPid)).toEqual([]);
    aOnCard.release();
    await aBeforeCommit.reached;
    expect(await receiptTableLocks(aPid)).toContain('RowExclusiveLock');

    const b = send(user.token, cardId, body).then((response) => response);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.blockingPids).toEqual([aPid]);
    aBeforeCommit.release();

    expectResult(await a, cardId, 1);
    expectResult(await b, cardId, 1);
    expect(await versionOf(cardId)).toBe(1);
    expect(await receiptsOf(body.operationId)).toHaveLength(1);
    expect(linesSince(mark).filter((line) => line.includes('Deadlock'))).toEqual([]);
  });
});

describe('a reused operation ID', () => {
  it('refuses another payload with OPERATION_ID_REUSED and changes nothing', async () => {
    const cardId = await card();
    const operationId = uuidv7();
    expectResult(await send(user.token, cardId, { operationId, note: 'a' }), cardId, 1);
    const stored = await receiptsOf(operationId);

    expectError(
      await send(user.token, cardId, { operationId, note: 'b' }),
      'OPERATION_ID_REUSED',
      409,
    );

    expect(await versionOf(cardId)).toBe(1);
    expect(await receiptsOf(operationId)).toEqual(stored);
  });

  // The stored row differs from the request in one column only: the hash is the one the
  // request produces, so only the command type or only the actor decides.
  it.each([
    ['another command type', 'command'],
    ['another actor', 'actor'],
  ])('refuses %s with OPERATION_ID_REUSED and changes nothing', async (_case, differs) => {
    const cardId = await card();
    const operationId = uuidv7();
    await insertOperationReceipt(client, {
      id: operationId,
      actorUserId: differs === 'actor' ? await insertUser(client) : user.userId,
      commandType: differs === 'command' ? 'test.card.other' : TEST_COMMAND_TYPE,
      payloadHash: payloadHash(TEST_COMMAND_TYPE, { cardId }, { note: 'a' }),
      targetType: 'card',
      targetId: cardId,
      cardId,
      status: 'APPLIED',
      outcomeCode: 'OK',
      resultRef: JSON.stringify({ cardId, version: 7 }),
    });
    const stored = await receiptsOf(operationId);
    const before = await versionOf(cardId);

    expectError(
      await send(user.token, cardId, { operationId, note: 'a' }),
      'OPERATION_ID_REUSED',
      409,
    );

    expect(await versionOf(cardId)).toBe(before);
    expect(await receiptsOf(operationId)).toEqual(stored);
  });
});

describe('a refused command', () => {
  it('commits a REJECTED receipt and answers its error envelope, the first time and again', async () => {
    const cardId = await card();
    const body = { operationId: uuidv7(), refuse: true };

    const first = await send(user.token, cardId, body);
    expectError(first, 'FORBIDDEN', 403);
    const rows = await receiptsOf(body.operationId);
    expect(rows).toEqual([
      expect.objectContaining({ status: 'REJECTED', outcome_code: 'FORBIDDEN', result_ref: null }),
    ]);
    expect(await versionOf(cardId)).toBe(0);

    const second = await send(user.token, cardId, body);
    expectError(second, 'FORBIDDEN', 403);
    expect(errorEnvelopeSchema.parse(second.body)).toEqual(errorEnvelopeSchema.parse(first.body));
    expect(await receiptsOf(body.operationId)).toEqual(rows);
    expect(await versionOf(cardId)).toBe(0);
  });
});

describe('a command that throws', () => {
  it('commits no receipt, and the same ID sent again runs normally', async () => {
    const cardId = await card();
    const operationId = uuidv7();

    expectError(await send(user.token, cardId, { operationId, fail: true }), 'INTERNAL_ERROR', 500);
    expect(await receiptsOf(operationId)).toEqual([]);
    expect(await versionOf(cardId)).toBe(0);

    expectResult(await send(user.token, cardId, { operationId }), cardId, 1);
    expect(await receiptsOf(operationId)).toEqual([
      expect.objectContaining({ status: 'APPLIED', outcome_code: 'OK' }),
    ]);
  });
});

describe('the horizon (V-17)', () => {
  it.each([
    ['more than 24 hours old', -24 * 3_600_000 - 60_000],
    ['more than 10 minutes ahead', 10 * 60_000 + 60_000],
  ])(
    'answers an ID issued %s with OPERATION_EXPIRED before any transaction',
    async (_case, offset) => {
      const cardId = await card();
      const operationId = idIssued(offset);
      const locks: LockEvent[] = [];
      useTransactionHooks({ beforeLock: (event) => void locks.push(event) });

      expectError(await send(user.token, cardId, { operationId }), 'OPERATION_EXPIRED', 400);

      expect(locks.filter((event) => event.label === TEST_COMMAND_TYPE)).toEqual([]);
      expect(await receiptsOf(operationId)).toEqual([]);
      expect(await versionOf(cardId)).toBe(0);
    },
  );
});

describe('a missing or malformed operation ID', () => {
  it.each([
    ['missing', {}],
    ['uppercase', { operationId: uuidv7().toUpperCase() }],
    ['a UUIDv4', { operationId: '0190a5f2-7c3b-4d4e-8f00-000000000001' }],
    ['not a string', { operationId: 7 }],
  ])('answers %s with VALIDATION_ERROR on its field', async (_case, body) => {
    const cardId = await card();
    expectFields(await send(user.token, cardId, body), ['body.operationId']);
    expect(await versionOf(cardId)).toBe(0);
  });
});

describe('the test command route', () => {
  it('does not exist in an application built from AppModule alone', async () => {
    const config = new AppConfig(
      parseEnvironment({ ...process.env, DATABASE_URL: testDb().url, PUBLIC_ORIGIN }),
      CONFIGURED_VALUES,
    );
    const logger = new ApiLogger(createJsonLogger({ write: () => undefined }));
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AppConfig)
      .useValue(config)
      .overrideProvider(ApiLogger)
      .useValue(logger)
      .compile();
    const plain = moduleRef.createNestApplication<NestExpressApplication>({ logger });
    configureApp(plain, config);
    await plain.init();
    try {
      const path = testCommandPath(uuidv7());
      expectError(
        await request(plain.getHttpServer()).post(path).send({ operationId: uuidv7() }),
        'NOT_FOUND',
        404,
      );
      // The same request reaches the mounted route: the session guard answers it.
      expectError(await api().post(path).send({ operationId: uuidv7() }), 'UNAUTHENTICATED', 401);
    } finally {
      await plain.close();
    }
  });
});
