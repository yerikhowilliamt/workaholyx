// The inbox through HTTP on real PostgreSQL (FR-25, AC-13): the page, the unread count and the
// mark-read of a notification, which its recipient sees only while they may read its card. The
// rule is one SQL predicate for the three routes; the matrix below runs every caller state of the
// workspace against it and, for each, compares the answer with `GET /cards/:cardId`, so the SQL
// and the policy function that coded the same rule first cannot drift apart unseen. Card titles
// are recorded secrets: none may reach a log line.
import {
  markReadResultSchema,
  notificationItemSchema,
  paginatedEnvelopeSchema,
  successEnvelopeSchema,
  unreadCountSchema,
} from '@workaholyx/contracts';
import type { Response } from 'supertest';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import {
  type NotificationEvent,
  cardContextRef,
  insertBoard,
  insertCard,
  insertNotification,
  insertOrganizationMembership,
  insertWorkspaceMembership,
} from '../support/fixtures';
import {
  NAME,
  WORKSPACE_ACTOR_STATES,
  accept,
  account,
  actorIn,
  api,
  as,
  expectAcceptance,
  expectError,
  expectFields,
  expectInvitation,
  expectNoSecretLogged,
  fixtureClient,
  newSession,
  openClient,
  ownedOrganization,
  ownedWorkspace,
  rateLimiter,
  recordSecret,
  setupGovernanceApp,
  testDb,
  tokenOfInvitation,
  uniqueBoardName,
  workspaceIn,
  type WorkspaceActor,
  workspaceActorIn,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

const pageEnvelope = paginatedEnvelopeSchema(notificationItemSchema);
const countEnvelope = successEnvelopeSchema(unreadCountSchema);
const readEnvelope = successEnvelopeSchema(markReadResultSchema);

const list = (token: string, query = '') => as(token).get(`/notifications${query}`);
const count = (token: string) => as(token).get('/notifications/unread-count');
const markRead = (token: string, id: string) => as(token).post(`/notifications/${id}/read`);

function expectPage(response: Response) {
  expect(response.status).toBe(200);
  const body = pageEnvelope.parse(response.body);
  return { items: body.data, meta: body.meta };
}
const idsOf = async (token: string, query = '') =>
  expectPage(await list(token, query)).items.map(({ id }) => id);

/**
 * The cursor the page writes after the notification `id`: its stored position, read from the
 * database, in the route's encoding. For a row the caller cannot page to (hidden, or foreign).
 */
async function cursorAt(id: string): Promise<string> {
  const { rows } = await fixtureClient().query<{ position: string }>(
    `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS position
       FROM notifications WHERE id = $1`,
    [id],
  );
  return Buffer.from(`${rows[0]?.position ?? ''}|${id}`, 'utf8').toString('base64url');
}

async function unread(token: string): Promise<number> {
  const response = await count(token);
  expect(response.status).toBe(200);
  return countEnvelope.parse(response.body).data.unreadCount;
}

interface Scene {
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly boardId: string;
  readonly organizationOwnerId: string;
  readonly organizationOwnerToken: string;
  readonly owner: WorkspaceActor;
  readonly member: WorkspaceActor;
}

/** A workspace with an owner and a member, who is the recipient of most tests, and one board. */
async function scene(): Promise<Scene> {
  const { organizationId, workspaceId, organizationOwner, owner } = await ownedWorkspace();
  const member = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  const boardId = await insertBoard(fixtureClient(), {
    workspaceId,
    createdByUserId: owner.userId,
    name: uniqueBoardName(),
  });
  return {
    organizationId,
    workspaceId,
    boardId,
    organizationOwnerId: organizationOwner.userId,
    organizationOwnerToken: organizationOwner.token,
    owner,
    member,
  };
}

interface CardRef {
  readonly cardId: string;
  readonly changeId: string;
  readonly title: string;
}

async function cardIn(
  s: Scene,
  boardId = s.boardId,
  workspaceId = s.workspaceId,
): Promise<CardRef> {
  const title = recordSecret(`Card ${uuidv7()}`);
  const { cardId, changeId } = await insertCard(fixtureClient(), {
    boardId,
    workspaceId,
    createdByUserId: s.owner.userId,
    assigneeUserId: s.owner.userId,
    title,
  });
  return { cardId, changeId, title };
}

/** A card of another workspace of the organization, where the recipient holds no episode. */
async function hiddenCard(s: Scene): Promise<CardRef> {
  const workspaceId = await workspaceIn(s.organizationId, s.organizationOwnerId);
  const boardId = await insertBoard(fixtureClient(), {
    workspaceId,
    createdByUserId: s.organizationOwnerId,
    name: uniqueBoardName(),
  });
  return cardIn(s, boardId, workspaceId);
}

async function notify(
  recipientUserId: string,
  cardId: string,
  overrides: {
    eventType?: NotificationEvent;
    actorUserId?: string | null;
    cardChangeId?: string | null;
    readAt?: Date | null;
  } = {},
): Promise<string> {
  const { notificationId } = await insertNotification(fixtureClient(), {
    recipientUserId,
    cardId,
    ...overrides,
  });
  return notificationId;
}

async function rowOf(id: string): Promise<{ readAt: Date | null; createdAt: Date }> {
  const [row] = await testDb().prisma.$queryRaw<{ readAt: Date | null; createdAt: Date }[]>`
    SELECT read_at AS "readAt", created_at AS "createdAt"
      FROM notifications WHERE id = ${id}::uuid`;
  if (row === undefined) throw new Error('No such notification.');
  return row;
}

function setMembership(actor: WorkspaceActor, action: 'deactivate' | 'reactivate', s: Scene) {
  if (actor.workspaceEpisodeId === null) throw new Error('The actor has no workspace episode.');
  return as(s.owner.token).post(
    `/workspaces/${s.workspaceId}/members/${actor.workspaceEpisodeId}/${action}`,
  );
}

describe('the inbox page (FR-25)', () => {
  it('lists the caller notifications newest first, each with the fields of the item', async () => {
    const s = await scene();
    const first = await cardIn(s);
    const second = await cardIn(s);
    const oldest = await notify(s.member.userId, first.cardId, { actorUserId: s.owner.userId });
    const middle = await notify(s.member.userId, second.cardId, {
      eventType: 'SUBMITTED_FOR_REVIEW',
      actorUserId: s.owner.userId,
      cardChangeId: second.changeId,
    });
    const newest = await notify(s.member.userId, first.cardId, {
      eventType: 'CARD_CANCELLED',
      actorUserId: null,
    });

    const { items, meta } = expectPage(await list(s.member.token));

    expect(items.map(({ id }) => id)).toEqual([newest, middle, oldest]);
    expect(meta).toEqual({ nextCursor: null, hasMore: false, limit: 50 });
    const written = async (id: string) => (await rowOf(id)).createdAt.toISOString();
    const [window] = await testDb().prisma.$queryRaw<{ closes: Date }[]>`
      SELECT dispute_closes_at AS closes FROM card_changes WHERE id = ${second.changeId}::uuid`;
    expect(items[1]).toEqual({
      id: middle,
      eventType: 'SUBMITTED_FOR_REVIEW',
      createdAt: await written(middle),
      readAt: null,
      actor: { id: s.owner.userId, name: NAME },
      card: {
        id: second.cardId,
        title: second.title,
        boardId: s.boardId,
        workspaceId: s.workspaceId,
      },
      cardChangeId: second.changeId,
      disputeClosesAt: window?.closes.toISOString(),
    });
    // A system event has no actor and a notification of a case no change.
    expect(items[0]).toMatchObject({
      eventType: 'CARD_CANCELLED',
      actor: null,
      cardChangeId: null,
      disputeClosesAt: null,
    });
    expect(items[2]).toMatchObject({
      eventType: 'ASSIGNED',
      cardChangeId: null,
      disputeClosesAt: null,
    });
  });

  it('shows the title the card has now, not the one it had when the notification was written', async () => {
    const s = await scene();
    const card = await cardIn(s);
    await notify(s.member.userId, card.cardId);
    const renamed = recordSecret(`Renamed ${uuidv7()}`);
    await fixtureClient().query('UPDATE cards SET title = $1 WHERE id = $2', [
      renamed,
      card.cardId,
    ]);

    expect(expectPage(await list(s.member.token)).items[0]?.card.title).toBe(renamed);
  });

  it('never lists another person notification, in the page or in the count', async () => {
    const s = await scene();
    const card = await cardIn(s);
    const own = await notify(s.member.userId, card.cardId);
    await notify(s.owner.userId, card.cardId);
    await notify(s.owner.userId, card.cardId, { eventType: 'APPROVED' });

    expect(await idsOf(s.member.token)).toEqual([own]);
    expect(await unread(s.member.token)).toBe(1);
    expect(await unread(s.owner.token)).toBe(2);
  });

  it('pages with a cursor: pages are full and disjoint, and a hidden row never makes one short', async () => {
    const s = await scene();
    const visible = await cardIn(s);
    const hidden = await hiddenCard(s);
    const oldest = await notify(s.member.userId, visible.cardId);
    const unseen = await notify(s.member.userId, hidden.cardId);
    const newest = await notify(s.member.userId, visible.cardId, { eventType: 'APPROVED' });

    const first = expectPage(await list(s.member.token, '?limit=1'));
    expect(first.items.map(({ id }) => id)).toEqual([newest]);
    expect(first.meta).toEqual({ nextCursor: await cursorAt(newest), hasMore: true, limit: 1 });

    // The page after it is the oldest visible one, not an empty page for the hidden row between.
    const second = expectPage(
      await list(s.member.token, `?limit=1&cursor=${first.meta.nextCursor ?? ''}`),
    );
    expect(second.items.map(({ id }) => id)).toEqual([oldest]);
    expect(second.meta).toEqual({ nextCursor: null, hasMore: false, limit: 1 });

    // Paging goes on from a row that has left the list (here: hidden since the page was read).
    expect(await idsOf(s.member.token, `?cursor=${await cursorAt(unseen)}`)).toEqual([oldest]);
  });

  it('orders notifications of the same time by ID and pages across the tie', async () => {
    const s = await scene();
    const card = await cardIn(s);
    const oldest = await notify(s.member.userId, card.cardId);
    const first = await notify(s.member.userId, card.cardId, { eventType: 'APPROVED' });
    const second = await notify(s.member.userId, card.cardId, { eventType: 'CARD_CANCELLED' });
    // Two rows written at one instant: only the ID tells them apart.
    await fixtureClient().query(
      `UPDATE notifications SET created_at = clock_timestamp() + interval '1 minute'
        WHERE id = ANY($1::uuid[])`,
      [[first, second]],
    );
    await fixtureClient().query(
      `UPDATE notifications SET created_at = (SELECT created_at FROM notifications WHERE id = $1)
        WHERE id = $2`,
      [first, second],
    );
    const expected = [first, second].sort().reverse();

    expect(await idsOf(s.member.token)).toEqual([...expected, oldest]);
    const pages: string[][] = [];
    let cursor = '';
    for (let round = 0; round < 3; round += 1) {
      const page = expectPage(await list(s.member.token, `?limit=1${cursor}`));
      pages.push(page.items.map(({ id }) => id));
      cursor = page.meta.nextCursor === null ? '' : `&cursor=${page.meta.nextCursor}`;
    }
    expect(pages).toEqual([[expected[0]], [expected[1]], [oldest]]);
    expect(cursor).toBe('');
  });

  it('answers a cursor that does not decode with 400 on query.cursor, never a 500', async () => {
    const s = await scene();
    const card = await cardIn(s);
    const id = await notify(s.member.userId, card.cardId);
    const foreign = await notify(s.owner.userId, card.cardId);
    const encoded = (text: string) => Buffer.from(text, 'utf8').toString('base64url');
    const malformed = [
      uuidv7(),
      foreign,
      card.cardId,
      'not-an-id',
      'abc=',
      encoded(`2026-12-01T10:00:00.000000Z`),
      encoded(`2026-12-01T10:00:00.000000Z|${id}|x`),
      encoded(`2026-12-01T10:00:00.000Z|${id}`),
      encoded(`2026-12-01 10:00:00.000000Z|${id}`),
      encoded(`2026-02-30T10:00:00.000000Z|${id}`),
      encoded(`2026-13-01T10:00:00.000000Z|${id}`),
      encoded(`2026-12-01T24:00:00.000000Z|${id}`),
      encoded(`0000-01-01T00:00:00.000000Z|${id}`),
      encoded(`2026-12-01T10:00:00.000000Z|${id.toUpperCase()}`),
      encoded(`2026-12-01T10:00:00.000000Z|not-an-id`),
    ];
    for (const cursor of malformed) {
      expectFields(await list(s.member.token, `?cursor=${cursor}`), ['query.cursor']);
    }
  });

  it('pages after any position a cursor carries, also that of another recipient, and shows only the caller rows', async () => {
    const s = await scene();
    const card = await cardIn(s);
    const oldest = await notify(s.member.userId, card.cardId);
    const foreign = await notify(s.owner.userId, card.cardId);
    await notify(s.member.userId, card.cardId, { eventType: 'APPROVED' });
    // The position of someone else's notification is no secret: the page holds the caller's
    // own rows after it, as for any position.
    expect(await idsOf(s.member.token, `?cursor=${await cursorAt(foreign)}`)).toEqual([oldest]);
  });

  it('answers the page after a notification that is gone exactly as while it existed', async () => {
    const s = await scene();
    const card = await cardIn(s);
    const gone = await cardIn(s);
    const oldest = await notify(s.member.userId, card.cardId);
    const middle = await notify(s.member.userId, gone.cardId);
    const newest = await notify(s.member.userId, card.cardId, { eventType: 'APPROVED' });
    const first = expectPage(await list(s.member.token, '?limit=2'));
    expect(first.items.map(({ id }) => id)).toEqual([newest, middle]);
    const after = `?cursor=${first.meta.nextCursor ?? ''}`;
    const before = await list(s.member.token, after);
    expect(expectPage(before).items.map(({ id }) => id)).toEqual([oldest]);

    // A card's purge deletes its notifications; the cursor named one of them.
    await fixtureClient().query('DELETE FROM notifications WHERE id = $1', [middle]);
    const later = await list(s.member.token, after);
    expect(later.status).toBe(before.status);
    expect(later.body).toEqual(before.body);
  });

  it('orders two notifications apart by microseconds only by their stored time, across pages', async () => {
    const s = await scene();
    const card = await cardIn(s);
    const ids = [
      await notify(s.member.userId, card.cardId),
      await notify(s.member.userId, card.cardId, { eventType: 'APPROVED' }),
    ].sort();
    const [low = '', high = ''] = ids;
    // Same millisecond: the lower ID one microsecond later, so the ID order is the wrong one.
    await fixtureClient().query(
      `UPDATE notifications
          SET created_at = CASE id WHEN $1::uuid THEN timestamptz '2026-12-01 10:00:00.000002+00'
                                   ELSE timestamptz '2026-12-01 10:00:00.000001+00' END
        WHERE id IN ($1::uuid, $2::uuid)`,
      [low, high],
    );
    const first = expectPage(await list(s.member.token, '?limit=1'));
    expect(first.items.map(({ id }) => id)).toEqual([low]);
    expect(await idsOf(s.member.token, `?cursor=${first.meta.nextCursor ?? ''}`)).toEqual([high]);
  });

  it.each(['0', '101', 'abc', '1.5', '-1'])(
    'answers limit=%s with 400 on query.limit',
    async (limit) => {
      const s = await scene();
      expectFields(await list(s.member.token, `?limit=${limit}`), ['query.limit']);
    },
  );

  it('answers an unknown query field with 400', async () => {
    const s = await scene();
    expectFields(await list(s.member.token, '?filter=unread'), ['query.filter']);
  });
});

describe('the unread count', () => {
  it('counts the visible unread notifications and drops by one after a mark-read', async () => {
    const s = await scene();
    const card = await cardIn(s);
    const hidden = await hiddenCard(s);
    expect(await unread(s.member.token)).toBe(0);
    const target = await notify(s.member.userId, card.cardId);
    await notify(s.member.userId, card.cardId, { eventType: 'APPROVED' });
    await notify(s.member.userId, card.cardId, { eventType: 'CARD_CANCELLED', readAt: new Date() });
    await notify(s.member.userId, hidden.cardId);

    expect(await unread(s.member.token)).toBe(2);
    expect((await markRead(s.member.token, target)).status).toBe(200);
    expect(await unread(s.member.token)).toBe(1);
  });

  it('is exact above the size of a page', async () => {
    const s = await scene();
    const card = await cardIn(s);
    for (let index = 0; index < 120; index += 1) await notify(s.member.userId, card.cardId);

    expect(await unread(s.member.token)).toBe(120);
  });
});

describe('marking a notification read', () => {
  it('sets readAt once and answers the first value to a repeat', async () => {
    const s = await scene();
    const card = await cardIn(s);
    const id = await notify(s.member.userId, card.cardId);

    const first = await markRead(s.member.token, id);
    expect(first.status).toBe(200);
    const result = readEnvelope.parse(first.body).data;
    expect(result.notificationId).toBe(id);
    const stored = (await rowOf(id)).readAt;
    expect(stored?.toISOString()).toBe(result.readAt);

    const repeat = readEnvelope.parse((await markRead(s.member.token, id)).body).data;
    expect(repeat).toEqual(result);
    expect((await rowOf(id)).readAt?.toISOString()).toBe(result.readAt);
    expect(expectPage(await list(s.member.token)).items[0]?.readAt).toBe(result.readAt);
  });

  it('keeps a readAt that was set before, whoever asks again', async () => {
    const s = await scene();
    const card = await cardIn(s);
    const earlier = new Date('2026-12-01T00:00:00.000Z');
    const id = await notify(s.member.userId, card.cardId, { readAt: earlier });

    const result = readEnvelope.parse((await markRead(s.member.token, id)).body).data;

    expect(result.readAt).toBe(earlier.toISOString());
  });

  it('answers 404 NOT_FOUND to another person, to a hidden notification and to an unknown ID, and writes nothing', async () => {
    const s = await scene();
    const card = await cardIn(s);
    const hidden = await hiddenCard(s);
    const foreign = await notify(s.owner.userId, card.cardId);
    const unseen = await notify(s.member.userId, hidden.cardId);

    for (const id of [foreign, unseen, uuidv7()]) {
      expectError(await markRead(s.member.token, id), 'NOT_FOUND', 404);
    }
    expect((await rowOf(foreign)).readAt).toBeNull();
    expect((await rowOf(unseen)).readAt).toBeNull();
    // The recipient of the foreign one still reads it.
    expect((await markRead(s.owner.token, foreign)).status).toBe(200);
  });

  it('answers a malformed ID with 400 on params.notificationId', async () => {
    const s = await scene();
    expectFields(await markRead(s.member.token, 'not-an-id'), ['params.notificationId']);
  });
});

describe('who sees a notification: the matrix of the workspace callers', () => {
  const VISIBLE: ReadonlySet<string> = new Set([
    'workspace member',
    'workspace owner',
    'organization owner',
  ]);

  /** One caller state: the page, the count and the mark-read answer as the card read does. */
  async function expectFollowsCardRead(
    s: Scene,
    recipient: { readonly userId: string; readonly token: string },
    visible: boolean,
  ): Promise<void> {
    const card = await cardIn(s);
    const id = await notify(recipient.userId, card.cardId);

    const listed = (await idsOf(recipient.token)).includes(id);
    const cardRead = await as(recipient.token).get(`/cards/${card.cardId}`);
    const unreadBefore = await unread(recipient.token);
    const read = await markRead(recipient.token, id);

    // Parity: the notification is in the inbox exactly when its recipient may read the card.
    expect(listed).toBe(cardRead.status === 200);
    expect(listed).toBe(visible);
    expect(unreadBefore).toBe(listed ? 1 : 0);
    if (listed) {
      expect(read.status).toBe(200);
      expect((await rowOf(id)).readAt).not.toBeNull();
    } else {
      expectError(read, 'NOT_FOUND', 404);
      expect((await rowOf(id)).readAt).toBeNull();
    }
  }

  it.each(WORKSPACE_ACTOR_STATES)(
    '%s: the page, the count and the mark-read follow the card read',
    async (state) => {
      const s = await scene();
      const recipient = await workspaceActorIn(s.workspaceId, s.organizationId, state);
      await expectFollowsCardRead(s, recipient, VISIBLE.has(state));
    },
  );

  // Recipients the ten states above cannot be: owners of other organizations, and people whose
  // owner episode ended, whose notifications must not follow them to an organization they left.
  const OTHER_STATES: Record<
    string,
    { visible: boolean; recipient: (s: Scene) => Promise<{ userId: string; token: string }> }
  > = {
    'owner of another organization': {
      visible: false,
      recipient: async () => (await ownedOrganization()).owner,
    },
    'removed from the organization': {
      visible: false,
      recipient: (s) => actorIn(s.organizationId, 'ended'),
    },
    'removed owner, now an organization member without a workspace episode': {
      visible: false,
      recipient: async (s) => {
        const removed = await actorIn(s.organizationId, 'ended');
        await insertOrganizationMembership(fixtureClient(), {
          organizationId: s.organizationId,
          userId: removed.userId,
          role: 'MEMBER',
        });
        return removed;
      },
    },
    // An Organization Owner reads every workspace of the organization whatever episode they
    // hold in it (FR-10).
    'organization owner whose workspace episode is deactivated': {
      visible: true,
      recipient: async (s) => {
        const owner = await actorIn(s.organizationId, 'owner');
        if (owner.episodeId === null) throw new Error('The owner has no organization episode.');
        await insertWorkspaceMembership(fixtureClient(), {
          workspaceId: s.workspaceId,
          organizationId: s.organizationId,
          userId: owner.userId,
          organizationMembershipId: owner.episodeId,
          role: 'MEMBER',
          status: 'DEACTIVATED',
          deactivatedAt: new Date(),
        });
        return owner;
      },
    },
  };

  it.each(Object.keys(OTHER_STATES))(
    '%s: the page, the count and the mark-read follow the card read',
    async (name) => {
      const s = await scene();
      const { visible, recipient } = OTHER_STATES[name] ?? { visible: false, recipient: null };
      if (recipient === null) throw new Error(`No such state: ${name}.`);
      await expectFollowsCardRead(s, await recipient(s), visible);
    },
  );

  it('keeps the notification of a card on an archived board visible (reads stay allowed)', async () => {
    const s = await scene();
    const card = await cardIn(s);
    const id = await notify(s.member.userId, card.cardId);
    await fixtureClient().query(
      `UPDATE boards SET status = 'ARCHIVED', archived_at = now(), archived_by_user_id = $1
        WHERE id = $2`,
      [s.owner.userId, s.boardId],
    );

    expect(await idsOf(s.member.token)).toEqual([id]);
    expect(await unread(s.member.token)).toBe(1);
    expect((await markRead(s.member.token, id)).status).toBe(200);
  });
});

describe('access that is lost and comes back (AC-13)', () => {
  it('hides the notification while the membership is deactivated and shows it again with its old readAt', async () => {
    const s = await scene();
    const card = await cardIn(s);
    const read = await notify(s.member.userId, card.cardId);
    const other = await notify(s.member.userId, card.cardId, { eventType: 'APPROVED' });
    const first = readEnvelope.parse((await markRead(s.member.token, read)).body).data;

    expect((await setMembership(s.member, 'deactivate', s)).status).toBe(200);
    expect(await idsOf(s.member.token)).toEqual([]);
    expect(await unread(s.member.token)).toBe(0);
    expectError(await markRead(s.member.token, other), 'NOT_FOUND', 404);

    expect((await setMembership(s.member, 'reactivate', s)).status).toBe(200);
    const items = expectPage(await list(s.member.token)).items;
    expect(items.map(({ id }) => id)).toEqual([other, read]);
    expect(items[1]?.readAt).toBe(first.readAt);
    expect(items[0]?.readAt).toBeNull();
    expect(await unread(s.member.token)).toBe(1);
  });

  it('shows the notification again, with its old readAt, when the member is removed and readmitted through a new invitation', async () => {
    const s = await scene();
    const card = await cardIn(s);
    const id = await notify(s.member.userId, card.cardId);
    const first = readEnvelope.parse((await markRead(s.member.token, id)).body).data;

    if (s.member.workspaceEpisodeId === null) throw new Error('The member has no episode.');
    const removed = await as(s.owner.token).post(
      `/workspaces/${s.workspaceId}/members/${s.member.workspaceEpisodeId}/remove`,
    );
    expect(removed.status).toBe(200);
    expect(await idsOf(s.member.token)).toEqual([]);
    expectError(await markRead(s.member.token, id), 'NOT_FOUND', 404);

    // Returning needs a new invitation (FR-09), which creates a new workspace episode: the
    // notification written before the old one ended must be visible again.
    const invitation = expectInvitation(
      await as(s.owner.token)
        .post(`/workspaces/${s.workspaceId}/invitations`)
        .send({ email: s.member.email, role: 'MEMBER' }),
      201,
    );
    expectAcceptance(await accept(s.member.token, await tokenOfInvitation(invitation.id)));

    const items = expectPage(await list(s.member.token)).items;
    expect(items.map((item) => [item.id, item.readAt])).toEqual([[id, first.readAt]]);
    expect(await unread(s.member.token)).toBe(0);
  });

  it('shows the notification again, with its old readAt, when the member is removed from the organization and readmitted by an Organization Owner', async () => {
    const s = await scene();
    const card = await cardIn(s);
    const id = await notify(s.member.userId, card.cardId);
    const first = readEnvelope.parse((await markRead(s.member.token, id)).body).data;

    if (s.member.episodeId === null) throw new Error('The member has no organization episode.');
    // Removal from the organization (not only from the workspace): the organization episode ends.
    const removed = await as(s.organizationOwnerToken).post(
      `/organizations/${s.organizationId}/members/${s.member.episodeId}/remove`,
    );
    expect(removed.status).toBe(200);
    expect(await idsOf(s.member.token)).toEqual([]);
    expect(await unread(s.member.token)).toBe(0);
    expectError(await markRead(s.member.token, id), 'NOT_FOUND', 404);

    // The way back (FR-02, D-24): an active Organization Owner invites them to the workspace.
    const invitation = expectInvitation(
      await as(s.organizationOwnerToken)
        .post(`/workspaces/${s.workspaceId}/invitations`)
        .send({ email: s.member.email, role: 'MEMBER' }),
      201,
    );
    expectAcceptance(await accept(s.member.token, await tokenOfInvitation(invitation.id)));

    const items = expectPage(await list(s.member.token)).items;
    expect(items.map((item) => [item.id, item.readAt])).toEqual([[id, first.readAt]]);
    expect(await unread(s.member.token)).toBe(0);
    expect((await as(s.member.token).get(`/cards/${card.cardId}`)).status).toBe(200);
  });

  it('keeps notifications across a logout and a new login', async () => {
    const s = await scene();
    const card = await cardIn(s);
    const id = await notify(s.member.userId, card.cardId);
    await markRead(s.member.token, id);

    expect((await as(s.member.token).post('/auth/logout')).status).toBe(204);
    const token = await newSession(s.member.email);

    const [item] = expectPage(await list(token)).items;
    expect(item?.id).toBe(id);
    expect(item?.readAt).not.toBeNull();
  });
});

describe('what the card commands write shows in the inbox', () => {
  it('lists the ASSIGNED of a created card with its CREATED change and the owner as actor', async () => {
    const s = await scene();
    await fixtureClient().query('UPDATE workspaces SET review_required = false WHERE id = $1', [
      s.workspaceId,
    ]);
    const title = recordSecret(`Card ${uuidv7()}`);
    const created = await as(s.owner.token)
      .post(`/boards/${s.boardId}/cards`)
      .send({ operationId: uuidv7(), title, assigneeUserId: s.member.userId });
    expect(created.status).toBe(200);

    const [item] = expectPage(await list(s.member.token)).items;

    expect(item).toMatchObject({
      eventType: 'ASSIGNED',
      readAt: null,
      actor: { id: s.owner.userId, name: NAME },
      card: { title, boardId: s.boardId, workspaceId: s.workspaceId },
    });
    expect(item?.cardChangeId).not.toBeNull();
  });

  it('carries the end of the dispute window the server stamped on the change, as the history does', async () => {
    const s = await scene();
    await fixtureClient().query('UPDATE workspaces SET review_required = false WHERE id = $1', [
      s.workspaceId,
    ]);
    const created = await as(s.owner.token)
      .post(`/boards/${s.boardId}/cards`)
      .send({
        operationId: uuidv7(),
        title: recordSecret(`Card ${uuidv7()}`),
        assigneeUserId: s.member.userId,
      });
    expect(created.status).toBe(200);
    const cardId = (created.body as { data: { cardId: string } }).data.cardId;

    const [item] = expectPage(await list(s.member.token)).items;
    const history = await as(s.owner.token).get(`/cards/${cardId}/changes`);
    const [change] = (history.body as { data: { id: string; disputeClosesAt: string | null }[] })
      .data;

    expect(change?.id).toBe(item?.cardChangeId);
    expect(item?.disputeClosesAt).not.toBeNull();
    expect(item?.disputeClosesAt).toBe(change?.disputeClosesAt);
  });
});

describe('every inbox route', () => {
  it('answers no session with 401 and an unverified account with 403, writing nothing', async () => {
    const s = await scene();
    const card = await cardIn(s);
    const id = await notify(s.member.userId, card.cardId);
    const unverified = await account();
    type Agent = Pick<ReturnType<typeof as>, 'get' | 'post'>;
    const sends = [
      (agent: Agent) => agent.get('/notifications'),
      (agent: Agent) => agent.get('/notifications/unread-count'),
      (agent: Agent) => agent.post(`/notifications/${id}/read`),
    ];
    for (const send of sends) {
      expectError(await send(api()), 'UNAUTHENTICATED', 401);
      expectError(await send(as(unverified.token)), 'EMAIL_NOT_VERIFIED', 403);
    }
    expect((await rowOf(id)).readAt).toBeNull();
  });

  it('carries the window of the change it names, not of another change of the card, and exactly as stamped', async () => {
    const s = await scene();
    await fixtureClient().query('UPDATE workspaces SET review_required = false WHERE id = $1', [
      s.workspaceId,
    ]);
    const created = await as(s.owner.token)
      .post(`/boards/${s.boardId}/cards`)
      .send({
        operationId: uuidv7(),
        title: recordSecret(`Card ${uuidv7()}`),
        assigneeUserId: s.member.userId,
      });
    expect(created.status).toBe(200);
    const cardId = (created.body as { data: { cardId: string } }).data.cardId;
    const started = await as(s.member.token)
      .post(`/cards/${cardId}/start`)
      .send({
        operationId: uuidv7(),
        expectedVersion: 0,
        contextRef: await cardContextRef(fixtureClient(), s.member.userId, cardId, { version: 0 }),
      });
    expect(started.status).toBe(200);
    const edited = await as(s.owner.token)
      .patch(`/cards/${cardId}`)
      .send({
        operationId: uuidv7(),
        expectedVersion: 1,
        contextRef: await cardContextRef(fixtureClient(), s.owner.userId, cardId, { version: 1 }),
        title: recordSecret(`Renamed ${uuidv7()}`),
      });
    expect(edited.status).toBe(200);

    // Three changes (CREATED, STARTED, edit) and a notification each for the first and the last.
    // Their windows are set to values no clock or sum of the row produces, so only a read of the
    // named change's own column can give them back (the anchor verification will extend windows).
    const stamped = [
      '2031-03-04T05:06:07.123Z',
      '2031-03-05T00:00:00.000Z',
      '2031-03-06T07:08:09.456Z',
    ];
    for (const [index, value] of stamped.entries()) {
      await fixtureClient().query(
        'UPDATE card_changes SET dispute_closes_at = $1 WHERE card_id = $2 AND sequence = $3',
        [value, cardId, index + 1],
      );
    }

    const items = expectPage(await list(s.member.token)).items;
    const history = await as(s.owner.token).get(`/cards/${cardId}/changes`);
    const windowOf = new Map(
      (history.body as { data: { id: string; disputeClosesAt: string }[] }).data.map((change) => [
        change.id,
        change.disputeClosesAt,
      ]),
    );

    expect(items.map(({ eventType, disputeClosesAt }) => [eventType, disputeClosesAt])).toEqual([
      ['CARD_INFO_CHANGED', stamped[2]],
      ['ASSIGNED', stamped[0]],
    ]);
    for (const item of items) {
      expect(item.disputeClosesAt).toBe(windowOf.get(item.cardChangeId ?? ''));
    }
  });

  it('takes no lock of the hierarchy: the three routes answer while its rows are held FOR UPDATE', async () => {
    const s = await scene();
    const card = await cardIn(s);
    // A notification that names a change, so the page reads that row as well.
    const id = await notify(s.member.userId, card.cardId, { cardChangeId: card.changeId });
    const holder = await openClient();
    try {
      await holder.query('BEGIN');
      for (const [table, rowId] of [
        ['organizations', s.organizationId],
        ['workspaces', s.workspaceId],
        ['boards', s.boardId],
        ['cards', card.cardId],
        ['card_changes', card.changeId],
        ['organization_memberships', s.member.episodeId],
        ['workspace_memberships', s.member.workspaceEpisodeId],
        ['users', s.member.userId],
      ] as const) {
        const held = await holder.query(`SELECT 1 FROM ${table} WHERE id = $1 FOR UPDATE`, [rowId]);
        expect(held.rowCount).toBe(1);
      }
      const holderPid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
        .rows[0]?.pid;

      // PostgreSQL decides "blocked", not a timer: a backend waiting behind the holder.
      const answered = async (request: Promise<Response>): Promise<number | 'blocked'> => {
        const state = { settled: false };
        const done = request
          .then((response) => response.status)
          .finally(() => {
            state.settled = true;
          });
        while (!state.settled) {
          const [waiting] = await testDb().prisma.$queryRaw<{ n: number }[]>`
            SELECT count(*)::int AS n FROM pg_stat_activity
             WHERE ${holderPid}::int = ANY(pg_blocking_pids(pid))`;
          if ((waiting?.n ?? 0) > 0) return 'blocked';
          await Promise.race([done.catch(() => undefined), new Promise((r) => setTimeout(r, 20))]);
        }
        return done;
      };
      const statuses = [
        await answered(list(s.member.token)),
        await answered(count(s.member.token)),
        await answered(markRead(s.member.token, id)),
      ];
      expect(statuses).toEqual([200, 200, 200]);
    } finally {
      await holder.query('ROLLBACK');
      await holder.end();
    }
  });

  it('has no rate limit: the three routes record no limiter window', async () => {
    const s = await scene();
    const card = await cardIn(s);
    const id = await notify(s.member.userId, card.cardId);
    const before = rateLimiter().size;

    for (let round = 0; round < 3; round += 1) {
      await list(s.member.token);
      await count(s.member.token);
      await markRead(s.member.token, id);
    }

    expect(rateLimiter().size).toBe(before);
  });

  it('logs no card title, name or token', async () => {
    const s = await scene();
    const card = await cardIn(s);
    const id = await notify(s.member.userId, card.cardId, { actorUserId: s.owner.userId });
    await list(s.member.token);
    await count(s.member.token);
    await markRead(s.member.token, id);

    expectNoSecretLogged();
  });
});
