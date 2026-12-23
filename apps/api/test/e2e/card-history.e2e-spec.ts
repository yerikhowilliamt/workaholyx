// The card history through HTTP on real PostgreSQL: `GET /cards/:cardId/changes` (FR-24). Every
// reader of the card's workspace reads it, as the card itself (FR-10); a page is ordered by the
// change sequence (ERD Q-06), comes from one READ ONLY snapshot and costs the same number of
// queries whatever it holds. The history is card content, so the steps are taken through the
// command routes and every text is a recorded secret.
import {
  type CardHistoryItem,
  cardHistoryItemSchema,
  paginatedEnvelopeSchema,
} from '@workaholyx/contracts';
import { PrismaPg } from '@prisma/adapter-pg';
import type { Response } from 'supertest';
import type { PrismaService } from '../../src/common/database/prisma.service';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { PrismaClient } from '../../src/generated/prisma/client';
import { CardHistoryService } from '../../src/modules/cards/card-history.service';
import { waitUntilBlocked } from '../support/barrier';
import {
  cardContextRef,
  insertAttachment,
  insertBoard,
  insertCard,
  insertCardAssignmentChange,
  insertCardChange,
  insertCardFieldChange,
} from '../support/fixtures';
import {
  account,
  api,
  as,
  expectError,
  expectFields,
  expectNoSecretLogged,
  fixtureClient,
  lockWaiterPid,
  openClient,
  ownedWorkspace,
  recordSecret,
  setupGovernanceApp,
  testDb,
  uniqueBoardName,
  verifierOf,
  WORKSPACE_ACTOR_STATES,
  type WorkspaceActorState,
  workspaceActorIn,
} from '../support/governance-app';

jest.setTimeout(60_000);

setupGovernanceApp();

const pageEnvelope = paginatedEnvelopeSchema(cardHistoryItemSchema);

interface Page {
  readonly items: CardHistoryItem[];
  readonly nextCursor: string | null;
}

function expectPage(response: Response): Page {
  expect(response.status).toBe(200);
  const parsed = pageEnvelope.parse(response.body);
  expect(parsed).toMatchObject({ errors: null, code: 'OK', status: 200 });
  return { items: parsed.data, nextCursor: parsed.meta.nextCursor };
}

const history = (token: string, cardId: string, query: Record<string, string> = {}) =>
  as(token).get(`/cards/${cardId}/changes`).query(query);

/** A card created through the command by an eligible Workspace Owner, assigned to a member. */
async function createdCard() {
  const { organizationId, workspaceId, owner } = await ownedWorkspace();
  await fixtureClient().query(
    'UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1',
    [owner.workspaceEpisodeId],
  );
  const boardId = await insertBoard(fixtureClient(), {
    workspaceId,
    createdByUserId: owner.userId,
    name: uniqueBoardName(),
  });
  const assignee = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  const title = recordSecret(`Card ${uuidv7()}`);
  const response = await as(owner.token).post(`/boards/${boardId}/cards`).send({
    operationId: uuidv7(),
    title,
    assigneeUserId: assignee.userId,
    reviewerUserId: owner.userId,
  });
  expect(response.status).toBe(200);
  const { cardId } = (response.body as { data: { cardId: string } }).data;
  return { organizationId, workspaceId, boardId, owner, assignee, title, cardId };
}

type Card = Awaited<ReturnType<typeof createdCard>>;

/** Sends one command with the card's current version and returns the version it answers. */
async function step(
  token: string,
  card: Card,
  version: number,
  path: string,
  body: Record<string, unknown> = {},
): Promise<number> {
  const send =
    path === ''
      ? as(token).patch(`/cards/${card.cardId}`)
      : as(token).post(`/cards/${card.cardId}/${path}`);
  // The token names the session's own user, at the version the command is based on.
  const { rows } = await fixtureClient().query<{ id: string }>(
    'SELECT user_id AS id FROM sessions WHERE token_verifier = $1',
    [verifierOf(token)],
  );
  const contextRef = await cardContextRef(fixtureClient(), rows[0]?.id ?? uuidv7(), card.cardId, {
    version,
  });
  const response = await send.send({
    operationId: uuidv7(),
    expectedVersion: version,
    contextRef,
    ...body,
  });
  expect(response.status).toBe(200);
  return (response.body as { data: { version: number } }).data.version;
}

async function nameOf(userId: string): Promise<string> {
  const [row] = await testDb().prisma.$queryRaw<{ name: string }[]>`
    SELECT name FROM users WHERE id = ${userId}::uuid`;
  return row?.name ?? '';
}

/** Every page from the first, `limit` at a time. */
async function walk(token: string, cardId: string, limit: number): Promise<CardHistoryItem[][]> {
  const pages: CardHistoryItem[][] = [];
  let cursor: string | null = null;
  do {
    const query: Record<string, string> = { limit: String(limit) };
    if (cursor !== null) query.cursor = cursor;
    const page = expectPage(await history(token, cardId, query));
    pages.push(page.items);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return pages;
}

/**
 * The FR-24 path: created, started, submitted, review started, returned, edited, reassigned
 * after the assignee left, resubmitted by the new assignee, review started and approved.
 */
async function workedCard() {
  const card = await createdCard();
  const second = await workspaceActorIn(card.workspaceId, card.organizationId, 'workspace member');
  const texts = {
    summary: recordSecret(`Summary ${uuidv7()}`),
    reason: recordSecret(`Reason ${uuidv7()}`),
    title: recordSecret(`Title ${uuidv7()}`),
    resubmission: recordSecret(`Summary ${uuidv7()}`),
  };
  let version = 0;
  version = await step(card.assignee.token, card, version, 'start');
  version = await step(card.assignee.token, card, version, 'submit', {
    workSummary: texts.summary,
  });
  version = await step(card.owner.token, card, version, 'begin-review');
  version = await step(card.owner.token, card, version, 'request-revision', {
    reason: texts.reason,
  });
  version = await step(card.owner.token, card, version, '', {
    title: texts.title,
    dueAt: '2026-12-24T17:00:00+07:00',
  });
  await fixtureClient().query(
    `UPDATE workspace_memberships SET status = 'ENDED', end_reason = 'LEFT', ended_at = now()
      WHERE id = $1`,
    [card.assignee.workspaceEpisodeId],
  );
  version = await step(card.owner.token, card, version, 'replace-assignment', {
    role: 'ASSIGNEE',
    newUserId: second.userId,
  });
  version = await step(second.token, card, version, 'submit', {
    workSummary: texts.resubmission,
  });
  version = await step(card.owner.token, card, version, 'begin-review');
  await step(card.owner.token, card, version, 'approve');
  return { card, second, texts };
}

describe('GET /cards/:cardId/changes', () => {
  it('reads back every step of the card in order, with its actor, text, fields and assignments', async () => {
    const { card, second, texts } = await workedCard();
    const owner = { id: card.owner.userId, name: await nameOf(card.owner.userId) };
    const assignee = { id: card.assignee.userId, name: await nameOf(card.assignee.userId) };
    const next = { id: second.userId, name: await nameOf(second.userId) };
    const page = expectPage(await history(card.owner.token, card.cardId));
    expect(page.nextCursor).toBeNull();
    const none = {
      workSummary: null,
      reason: null,
      fields: [],
      assignments: [],
      comment: null,
      attachment: null,
      finality: 'OPEN',
    };
    const moved = (from: string, to: string) => ({ fromStatus: from, toStatus: to });
    // toEqual ignores the keys set to undefined: the times and IDs are compared with the rows below.
    const untimed = page.items.map((item) => ({
      ...item,
      id: undefined,
      persistedAt: undefined,
      disputeClosesAt: undefined,
    }));
    expect(untimed).toEqual([
      {
        ...none,
        sequence: 1,
        changeType: 'CREATED',
        actor: owner,
        fromStatus: null,
        toStatus: null,
        assignments: [
          { role: 'ASSIGNEE', previous: null, next: assignee, reason: 'INITIAL' },
          { role: 'REVIEWER', previous: null, next: owner, reason: 'INITIAL' },
        ],
      },
      {
        ...none,
        sequence: 2,
        changeType: 'STARTED',
        actor: assignee,
        ...moved('TO_DO', 'IN_PROGRESS'),
      },
      {
        ...none,
        sequence: 3,
        changeType: 'SUBMITTED',
        actor: assignee,
        ...moved('IN_PROGRESS', 'AWAITING_REVIEW'),
        workSummary: texts.summary,
      },
      {
        ...none,
        sequence: 4,
        changeType: 'REVIEW_STARTED',
        actor: owner,
        ...moved('AWAITING_REVIEW', 'IN_REVIEW'),
      },
      {
        ...none,
        sequence: 5,
        changeType: 'REVISION_REQUESTED',
        actor: owner,
        ...moved('IN_REVIEW', 'IN_PROGRESS'),
        reason: texts.reason,
      },
      {
        ...none,
        sequence: 6,
        changeType: 'METADATA_EDITED',
        actor: owner,
        fromStatus: null,
        toStatus: null,
        fields: [
          { field: 'TITLE', before: card.title, after: texts.title },
          { field: 'DUE_AT', before: null, after: '2026-12-24T10:00:00.000Z' },
        ],
      },
      {
        ...none,
        sequence: 7,
        changeType: 'ASSIGNMENT_REPLACED',
        actor: owner,
        fromStatus: null,
        toStatus: null,
        assignments: [{ role: 'ASSIGNEE', previous: assignee, next, reason: 'MEMBER_LEFT' }],
      },
      {
        ...none,
        sequence: 8,
        changeType: 'SUBMITTED',
        actor: next,
        ...moved('IN_PROGRESS', 'AWAITING_REVIEW'),
        workSummary: texts.resubmission,
      },
      {
        ...none,
        sequence: 9,
        changeType: 'REVIEW_STARTED',
        actor: owner,
        ...moved('AWAITING_REVIEW', 'IN_REVIEW'),
      },
      {
        ...none,
        sequence: 10,
        changeType: 'APPROVED',
        actor: owner,
        ...moved('IN_REVIEW', 'DONE'),
      },
    ]);
    const stored = await testDb().prisma.$queryRaw<
      { id: string; persistedAt: Date; disputeClosesAt: Date }[]
    >`SELECT id, persisted_at AS "persistedAt", dispute_closes_at AS "disputeClosesAt"
        FROM card_changes WHERE card_id = ${card.cardId}::uuid ORDER BY sequence`;
    expect(
      page.items.map(({ id, persistedAt, disputeClosesAt }) => ({
        id,
        persistedAt,
        disputeClosesAt,
      })),
    ).toEqual(
      stored.map((row) => ({
        id: row.id,
        persistedAt: row.persistedAt.toISOString(),
        disputeClosesAt: row.disputeClosesAt.toISOString(),
      })),
    );
  });

  it.each([1, 3, 4, 10, 11])('walks every change once at %i per page', async (limit) => {
    const { card } = await workedCard();
    const pages = await walk(card.owner.token, card.cardId, limit);
    expect(pages.map((items) => items.length)).toEqual(
      Array.from({ length: Math.ceil(10 / limit) }, (_, index) =>
        Math.min(limit, 10 - index * limit),
      ),
    );
    expect(pages.flat().map((item) => item.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('answers 25 changes by default and at most 25 at a time, and a page of the largest texts stays near 3 MB', async () => {
    const card = await createdCard();
    // The largest description the schema takes, in the characters JSON escapes at six bytes each.
    let version = 0;
    for (let edit = 0; edit < 26; edit += 1) {
      const description = `${String.fromCharCode(1).repeat(9_999)}${String(edit % 10)}`;
      version = await step(card.owner.token, card, version, '', { description });
    }
    const first = await history(card.owner.token, card.cardId);
    const page = expectPage(first);
    expect(page.items).toHaveLength(25);
    expect(page.nextCursor).not.toBeNull();
    // The page after sequence 2 is 25 edits that each carry both texts: the largest page the route can
    // send. The first page starts with the small CREATED change, so it is lighter than the worst one.
    const small = expectPage(await history(card.owner.token, card.cardId, { limit: '2' }));
    const worst = await history(card.owner.token, card.cardId, {
      cursor: small.nextCursor ?? '',
    });
    expect(expectPage(worst).items).toHaveLength(25);
    const worstBytes = JSON.stringify(worst.body).length;
    expect(worstBytes).toBeGreaterThan(2_900_000);
    expect(worstBytes).toBeLessThan(3_200_000);
    const rest = expectPage(
      await history(card.owner.token, card.cardId, { cursor: page.nextCursor ?? '' }),
    );
    expect(rest.items.map((item) => item.sequence)).toEqual([26, 27]);
    expect(rest.nextCursor).toBeNull();
    expectPage(await history(card.owner.token, card.cardId, { limit: '25' }));
  });

  it('keeps paging when a change is added between two pages, and shows it on a later page', async () => {
    const card = await createdCard();
    const version = await step(card.assignee.token, card, 0, 'start');
    const first = expectPage(await history(card.owner.token, card.cardId, { limit: '1' }));
    expect(first.items.map((item) => item.sequence)).toEqual([1]);
    await step(card.assignee.token, card, version, 'submit', {
      workSummary: recordSecret(`Summary ${uuidv7()}`),
    });
    const second = expectPage(
      await history(card.owner.token, card.cardId, { limit: '1', cursor: first.nextCursor ?? '' }),
    );
    expect(second.items.map((item) => item.changeType)).toEqual(['STARTED']);
    const third = expectPage(
      await history(card.owner.token, card.cardId, { limit: '1', cursor: second.nextCursor ?? '' }),
    );
    expect(third.items.map((item) => item.changeType)).toEqual(['SUBMITTED']);
    expect(third.nextCursor).toBeNull();
  });

  it("names the file of a removal after a decision restored it: the link is the change's own, not the file's removal pointer", async () => {
    const card = await createdCard();
    const { attachmentId, addedChangeId, removedChangeId } = await insertAttachment(
      fixtureClient(),
      { cardId: card.cardId, state: 'REMOVED', withRemoval: true, originalFilename: 'plan.txt' },
    );
    // What a decision that restores the file does to the row (ERD §2.4): the removal pointer clears.
    await fixtureClient().query(
      "UPDATE attachments SET state = 'ACTIVE', removed_change_id = NULL WHERE id = $1",
      [attachmentId],
    );

    const page = expectPage(await history(card.owner.token, card.cardId));

    const file = {
      id: attachmentId,
      filename: 'plan.txt',
      sizeBytes: 1024,
      contentType: 'text/plain',
      state: 'ACTIVE',
    };
    expect(
      page.items
        .filter((item) => item.attachment !== null)
        .map((item) => ({ id: item.id, changeType: item.changeType, attachment: item.attachment })),
    ).toEqual([
      { id: addedChangeId, changeType: 'ATTACHMENT_ADDED', attachment: file },
      { id: removedChangeId, changeType: 'ATTACHMENT_REMOVED', attachment: file },
    ]);
  });

  it('refuses a cursor that is not a change of this card, and a malformed query, with its field path', async () => {
    const card = await createdCard();
    const other = await createdCard();
    const [foreign] = expectPage(await history(other.owner.token, other.cardId)).items;
    expectFields(await history(card.owner.token, card.cardId, { cursor: foreign?.id ?? '' }), [
      'query.cursor',
    ]);
    expectFields(await history(card.owner.token, card.cardId, { cursor: card.cardId }), [
      'query.cursor',
    ]);
    expectFields(await history(card.owner.token, card.cardId, { cursor: 'x' }), ['query.cursor']);
    for (const limit of ['0', '26', '101', 'ten', '-1']) {
      expectFields(await history(card.owner.token, card.cardId, { limit }), ['query.limit']);
    }
    expectFields(await history(card.owner.token, card.cardId, { order: 'desc' }), ['query.order']);
    expectFields(await as(card.owner.token).get('/cards/card/changes'), ['params.cardId']);
  });

  // The matrix of the card routes, row "Read a card and its history".
  const READ: Record<WorkspaceActorState, [number, string]> = {
    none: [404, 'NOT_FOUND'],
    'organization member': [404, 'NOT_FOUND'],
    'deactivated organization member': [404, 'NOT_FOUND'],
    'ended in workspace': [404, 'NOT_FOUND'],
    'deactivated in workspace': [403, 'FORBIDDEN'],
    'deactivated in organization': [403, 'FORBIDDEN'],
    'workspace member': [200, 'OK'],
    'workspace owner': [200, 'OK'],
    'organization owner': [200, 'OK'],
    'other workspace owner': [404, 'NOT_FOUND'],
  };

  it.each(WORKSPACE_ACTOR_STATES)(
    'answers a caller who is %s as the matrix says, and writes nothing',
    async (state) => {
      const card = await createdCard();
      const caller = await workspaceActorIn(card.workspaceId, card.organizationId, state);
      const before = await storedState(card.cardId);
      const response = await history(caller.token, card.cardId);
      const [status, code] = READ[state];
      if (code === 'OK') {
        expect(expectPage(response).items.map((item) => item.changeType)).toEqual(['CREATED']);
      } else {
        expectError(response, code as 'NOT_FOUND' | 'FORBIDDEN', status);
        expect(JSON.stringify(response.body)).not.toContain(card.title);
      }
      expect(await storedState(card.cardId)).toEqual(before);
    },
  );

  it.each(WORKSPACE_ACTOR_STATES.filter((state) => READ[state][1] !== 'OK'))(
    'answers a caller who is %s by the matrix before it reads the cursor',
    async (state) => {
      const card = await createdCard();
      const other = await createdCard();
      const [foreign] = expectPage(await history(other.owner.token, other.cardId)).items;
      const caller = await workspaceActorIn(card.workspaceId, card.organizationId, state);
      const [status, code] = READ[state];
      for (const cursor of [foreign?.id ?? '', uuidv7()]) {
        const response = await history(caller.token, card.cardId, { cursor });
        expectError(response, code as 'NOT_FOUND' | 'FORBIDDEN', status);
      }
    },
  );

  it('answers 404 for a card of another organization, even to its owner, and for an unknown card', async () => {
    const card = await createdCard();
    const other = await createdCard();
    expectError(await history(other.owner.token, card.cardId), 'NOT_FOUND', 404);
    expectError(await history(card.owner.token, uuidv7()), 'NOT_FOUND', 404);
    // Before the cursor too: a 400 here would tell any account that the card ID exists.
    expectError(await history(card.owner.token, uuidv7(), { cursor: uuidv7() }), 'NOT_FOUND', 404);
    expectError(
      await history(other.owner.token, card.cardId, { cursor: uuidv7() }),
      'NOT_FOUND',
      404,
    );
  });

  it('answers a former assignee by their access now, not by their place in the history', async () => {
    const { card } = await workedCard();
    expectError(await history(card.assignee.token, card.cardId), 'NOT_FOUND', 404);
  });

  it('answers 401 without a session and 403 EMAIL_NOT_VERIFIED for an unverified account', async () => {
    const card = await createdCard();
    expectError(await api().get(`/cards/${card.cardId}/changes`), 'UNAUTHENTICATED', 401);
    const unverified = await account();
    expectError(await history(unverified.token, card.cardId), 'EMAIL_NOT_VERIFIED', 403);
  });

  it('reads a page from the snapshot of its first query: a change committed meanwhile is not on it', async () => {
    const card = await createdCard();
    const holder = await openClient();
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE card_changes IN ACCESS EXCLUSIVE MODE');
      // supertest sends a request only once it is awaited or then'd.
      const answer = history(card.owner.token, card.cardId).then((r) => r);
      const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
      expect(wait.blockingPids).toEqual([(holder as unknown as { processID: number }).processID]);
      await insertCardChange(holder, {
        cardId: card.cardId,
        actorUserId: card.owner.userId,
        changeType: 'STARTED',
        fromStatus: 'TO_DO',
        toStatus: 'IN_PROGRESS',
        resultingCardVersion: 1,
      });
      await holder.query('COMMIT');
      expect(expectPage(await answer).items.map((item) => item.sequence)).toEqual([1]);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
    expect(
      expectPage(await history(card.owner.token, card.cardId)).items.map((item) => item.sequence),
    ).toEqual([1, 2]);
  });

  it('writes no title, summary, reason or other recorded secret to a log line', async () => {
    const { card } = await workedCard();
    expect(expectPage(await history(card.owner.token, card.cardId)).items).toHaveLength(10);
    expectNoSecretLogged();
  });

  it('runs the same number of queries for one change as for a page of 41 with field and assignment rows', async () => {
    const counting = new PrismaClient({
      adapter: new PrismaPg({ connectionString: testDb().url }),
      log: [{ emit: 'event', level: 'query' }],
    });
    let queries = 0;
    counting.$on('query', () => {
      queries += 1;
    });
    try {
      const reader = new CardHistoryService(counting as unknown as PrismaService);
      const counts: number[] = [];
      for (const size of [1, 41]) {
        const { workspaceId, owner } = await ownedWorkspace();
        const boardId = await insertBoard(fixtureClient(), {
          workspaceId,
          createdByUserId: owner.userId,
        });
        const { cardId } = await insertCard(fixtureClient(), { boardId, workspaceId });
        // Half edits with two field rows, half replacements with their assignment row.
        for (let version = 1; version < size; version += 1) {
          const edit = version % 2 === 1;
          const changeId = await insertCardChange(fixtureClient(), {
            cardId,
            changeType: edit ? 'METADATA_EDITED' : 'ASSIGNMENT_REPLACED',
            baseCardVersion: version - 1,
            resultingCardVersion: version,
          });
          if (edit) {
            await insertCardFieldChange(fixtureClient(), { changeId, field: 'TITLE' });
            await insertCardFieldChange(fixtureClient(), { changeId, field: 'PRIORITY' });
          } else {
            await insertCardAssignmentChange(fixtureClient(), {
              changeId,
              previousUserId: owner.userId,
              reason: 'MEMBER_LEFT',
            });
          }
        }
        queries = 0;
        const page = await reader.page(owner.userId, cardId, { limit: 50 });
        expect(page.items).toHaveLength(size);
        counts.push(queries);
      }
      expect(counts[1]).toBe(counts[0]);
    } finally {
      await counting.$disconnect();
    }
  });
});

/** Every row a read could touch, with its row version. */
async function storedState(cardId: string): Promise<unknown[]> {
  return testDb().prisma.$queryRaw<unknown[]>`
    SELECT c.xmin::text AS card,
           (SELECT array_agg(ch.xmin::text ORDER BY ch.sequence) FROM card_changes ch
             WHERE ch.card_id = c.id) AS changes
      FROM cards c WHERE c.id = ${cardId}::uuid`;
}
