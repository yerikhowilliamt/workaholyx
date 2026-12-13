// The board summary on real PostgreSQL (System Design §4.6, §9.2): its revision and its cards come
// from one REPEATABLE READ, READ ONLY view, even when a card and a new revision commit between
// the two reads, and it runs the same number of queries for 1 card as for 50.
//
// The pause between the two reads is a controlled dependency: the test transaction holds the
// `cards` table ACCESS EXCLUSIVE, so the summary reads the board and then waits on its card query,
// which pg_stat_activity shows; the holder then adds a card, advances the revision and commits.
import { PrismaPg } from '@prisma/adapter-pg';
import { Client } from 'pg';
import { connectTestDatabase, type TestDatabase } from '../../../test/integration/database';
import { waitUntilBlocked } from '../../../test/support/barrier';
import {
  insertBoard,
  insertCard,
  insertOrganization,
  insertOrganizationMembership,
  insertUser,
  insertWorkspace,
} from '../../../test/support/fixtures';
import { openSchemaSession, type SchemaSession } from '../../../test/support/schema';
import { AppConfig, parseEnvironment } from '../../common/config/config.module';
import { CONFIGURED_VALUES } from '../../common/config/configured-values';
import type { PrismaService } from '../../common/database/prisma.service';
import { PrismaClient } from '../../generated/prisma/client';
import { BoardSummaryService, inReadOnlySnapshot } from './board-summary.service';

jest.setTimeout(30_000);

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

const summaries = (prisma: PrismaClient) =>
  new BoardSummaryService(
    prisma as unknown as PrismaService,
    new AppConfig(parseEnvironment(process.env), CONFIGURED_VALUES),
  );

/** A board of an ACTIVE workspace and a reader of it: the active Organization Owner. */
async function boardAndReader(): Promise<{ boardId: string; userId: string }> {
  const userId = await insertUser(schema.client);
  const organizationId = await insertOrganization(schema.client, { createdByUserId: userId });
  await insertOrganizationMembership(schema.client, { organizationId, userId, role: 'OWNER' });
  const workspaceId = await insertWorkspace(schema.client, {
    organizationId,
    createdByUserId: userId,
    status: 'ACTIVE',
    activatedAt: new Date(),
  });
  await schema.client.query(
    `INSERT INTO workspace_status_labels (workspace_id, status, display_name)
     SELECT $1, s, initcap(s::text) FROM unnest(enum_range(NULL::card_status)) AS s`,
    [workspaceId],
  );
  const boardId = await insertBoard(schema.client, { workspaceId, createdByUserId: userId });
  return { boardId, userId };
}

const cardIds = (summary: Awaited<ReturnType<BoardSummaryService['read']>>): string[] =>
  summary.columns.flatMap((column) => column.cards.map((card) => card.id));

it('reads the revision and the cards from one view: a card committed in between is not shown', async () => {
  const { boardId, userId } = await boardAndReader();
  const { cardId: before } = await insertCard(schema.client, { boardId });
  const holder = new Client({ connectionString: db.url });
  await holder.connect();
  let read: Promise<Awaited<ReturnType<BoardSummaryService['read']>>> | undefined;
  let after: string;
  try {
    await holder.query('BEGIN');
    await holder.query('LOCK TABLE cards IN ACCESS EXCLUSIVE MODE');
    const holderPid = (holder as unknown as { processID: number }).processID;
    read = summaries(db.prisma).read(userId, boardId);
    // The summary has read the board row and waits on its card query, behind the holder.
    const waiter = await blockedBy(holderPid);
    const wait = await waitUntilBlocked(db.prisma, waiter);
    expect(wait.blockingPids).toEqual([holderPid]);
    expect(await queryOf(waiter)).toMatch(/FROM cards c/);
    after = (await insertCard(holder, { boardId })).cardId;
    await holder.query('UPDATE boards SET board_revision = board_revision + 1 WHERE id = $1', [
      boardId,
    ]);
    await holder.query('COMMIT');
    const summary = await read;
    expect(summary.board.boardRevision).toBe(0);
    expect(cardIds(summary)).toEqual([before]);
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
    await read?.catch(() => undefined);
  }
  // The commit happened: the next summary shows both, with the new revision.
  const next = await summaries(db.prisma).read(userId, boardId);
  expect(next.board.boardRevision).toBe(1);
  expect(cardIds(next)).toEqual([before, after]);
});

it('reads the board and the authority inside its snapshot, never through the plain client', async () => {
  const { boardId, userId } = await boardAndReader();
  const cardId = (await insertCard(schema.client, { boardId })).cardId;
  // A client with only $transaction: a query sent outside the snapshot fails.
  const onlyTransactions = {
    $transaction: db.prisma.$transaction.bind(db.prisma),
  } as unknown as PrismaClient;
  expect(cardIds(await summaries(onlyTransactions).read(userId, boardId))).toEqual([cardId]);
});

it('runs REPEATABLE READ and READ ONLY, so it cannot write', async () => {
  const settings = await inReadOnlySnapshot(
    db.prisma,
    (tx) => tx.$queryRaw<{ isolation: string; readOnly: string }[]>`
      SELECT current_setting('transaction_isolation') AS isolation,
             current_setting('transaction_read_only') AS "readOnly"`,
  );
  expect(settings).toEqual([{ isolation: 'repeatable read', readOnly: 'on' }]);
  await expect(
    inReadOnlySnapshot(db.prisma, (tx) => tx.$executeRaw`UPDATE boards SET name = name`),
  ).rejects.toThrow(/read-only transaction/);
});

it('runs the same number of queries for a board of 1 card and one of 50', async () => {
  const counting = new PrismaClient({
    adapter: new PrismaPg({ connectionString: db.url }),
    log: [{ emit: 'event', level: 'query' }],
  });
  let queries = 0;
  counting.$on('query', () => {
    queries += 1;
  });
  try {
    const counts: number[] = [];
    for (const size of [1, 50]) {
      const { boardId, userId } = await boardAndReader();
      for (let index = 0; index < size; index += 1) {
        const reviewerUserId = await insertUser(schema.client);
        await insertCard(schema.client, { boardId, reviewerUserId });
      }
      queries = 0;
      const summary = await summaries(counting).read(userId, boardId);
      expect(cardIds(summary)).toHaveLength(size);
      counts.push(queries);
    }
    // SET TRANSACTION, the board, the Organization Owner check, the cards, the deletion requests of
    // the board's cards, the effective members (the holds of every card), COMMIT; Prisma does not
    // report the BEGIN.
    expect(counts).toEqual([7, 7]);
  } finally {
    await counting.$disconnect();
  }
});

/** The backend that waits on a lock `pid` holds; the poll interval only paces the queries. */
async function blockedBy(pid: number): Promise<number> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const [row] = await db.prisma.$queryRaw<{ pid: number }[]>`
      SELECT pid FROM pg_stat_activity WHERE ${pid}::int = ANY (pg_blocking_pids(pid))`;
    if (row !== undefined) return row.pid;
    if (Date.now() > deadline) throw new Error('No backend waited on the holder.');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function queryOf(pid: number): Promise<string> {
  const [row] = await db.prisma.$queryRaw<{ query: string }[]>`
    SELECT query FROM pg_stat_activity WHERE pid = ${pid}::int`;
  return row?.query ?? '';
}
