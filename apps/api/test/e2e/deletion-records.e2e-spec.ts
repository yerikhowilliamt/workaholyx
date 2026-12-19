// The deletion records of a workspace (FR-33, ERD Q-17, AC-47) through HTTP on real PostgreSQL:
// `GET /workspaces/:workspaceId/deletion-records` answers a cursor page of the cards purged from
// the workspace, newest first, to an active Workspace Owner or an active Organization Owner of its
// organization only. A record holds IDs and times, so the page names no card content. Records
// are written as fixtures: a record outlives its card and has no foreign key to it.
import { deletionRecordSchema, paginatedEnvelopeSchema } from '@workaholyx/contracts';
import type { Response } from 'supertest';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { insertCardDeletionRecord, insertUser } from '../support/fixtures';
import {
  account,
  api,
  as,
  expectError,
  expectFields,
  fixtureClient,
  ownedWorkspace,
  setupGovernanceApp,
  WORKSPACE_ACTOR_STATES,
  type WorkspaceActorState,
  workspaceActorIn,
} from '../support/governance-app';

jest.setTimeout(60_000);

setupGovernanceApp();

const pageEnvelope = paginatedEnvelopeSchema(deletionRecordSchema);

const list = (token: string, workspaceId: string, query = '') =>
  as(token).get(`/workspaces/${workspaceId}/deletion-records${query}`);

/** The page of a 200, after checking the envelope against the contract. */
function expectPage(response: Response) {
  expect(response.status).toBe(200);
  const body = pageEnvelope.parse(response.body);
  return { items: body.data, meta: body.meta };
}

const cardIdsOf = (response: Response): string[] =>
  expectPage(response).items.map(({ cardId }) => cardId);

/** A record of the workspace, deleted `minutesAgo` before now, requested by `userId`. */
async function recordIn(
  workspaceId: string,
  options: {
    readonly minutesAgo?: number;
    readonly deletedAt?: Date;
    readonly userId?: string;
  } = {},
): Promise<string> {
  const { cardId } = await insertCardDeletionRecord(fixtureClient(), {
    workspaceId,
    deletedByUserId: options.userId ?? (await insertUser(fixtureClient())),
    deletedAt: options.deletedAt ?? new Date(Date.now() - (options.minutesAgo ?? 0) * 60_000),
  });
  return cardId;
}

// AC-47: both owner kinds read; a member who is not an owner, or an owner whose episode is
// DEACTIVATED, 403; a caller with no current episode that reaches the workspace 404 (the read
// rule), so the records of a workspace are never confirmed to an outsider.
const DENIED: Partial<
  Record<WorkspaceActorState, readonly [404 | 403, 'NOT_FOUND' | 'FORBIDDEN']>
> = {
  none: [404, 'NOT_FOUND'],
  'organization member': [404, 'NOT_FOUND'],
  'deactivated organization member': [404, 'NOT_FOUND'],
  'ended in workspace': [404, 'NOT_FOUND'],
  'deactivated in workspace': [403, 'FORBIDDEN'],
  'deactivated in organization': [403, 'FORBIDDEN'],
  'workspace member': [403, 'FORBIDDEN'],
  'other workspace owner': [404, 'NOT_FOUND'],
};

describe('who may read the deletion records', () => {
  it.each(WORKSPACE_ACTOR_STATES)(
    'answers a caller who is %s as the matrix says',
    async (state) => {
      const { organizationId, workspaceId } = await ownedWorkspace();
      const cardId = await recordIn(workspaceId);
      const caller = await workspaceActorIn(workspaceId, organizationId, state);
      const denied = DENIED[state];
      if (denied !== undefined) {
        // The refusal comes before the cursor is judged, so a record's card ID and an unknown
        // ID answer alike and a refused caller never learns which cards were purged here.
        for (const query of ['', `?cursor=${cardId}`, `?cursor=${uuidv7()}`]) {
          expectError(await list(caller.token, workspaceId, query), denied[1], denied[0]);
        }
        return;
      }
      expect(cardIdsOf(await list(caller.token, workspaceId))).toEqual([cardId]);
    },
  );

  it('answers NOT_FOUND to the Organization Owner of another organization', async () => {
    const { workspaceId } = await ownedWorkspace();
    await recordIn(workspaceId);
    const other = await ownedWorkspace();
    expectError(await list(other.organizationOwner.token, workspaceId), 'NOT_FOUND', 404);
    expectError(await list(other.owner.token, workspaceId), 'NOT_FOUND', 404);
  });

  it('answers 404 for an unknown workspace, 400 for a bad ID, 401 without a session and 403 for an unverified email', async () => {
    const { owner, workspaceId } = await ownedWorkspace();
    expectError(await list(owner.token, uuidv7()), 'NOT_FOUND', 404);
    expectFields(await list(owner.token, 'not-an-id'), ['params.workspaceId']);
    expectError(
      await api().get(`/workspaces/${workspaceId}/deletion-records`),
      'UNAUTHENTICATED',
      401,
    );
    const unverified = await account();
    expectError(await list(unverified.token, workspaceId), 'EMAIL_NOT_VERIFIED', 403);
  });
});

describe('the page', () => {
  it('holds the card ID, the requester with the current name and the deletion time, and nothing else', async () => {
    const { owner, workspaceId } = await ownedWorkspace();
    const userId = await insertUser(fixtureClient());
    const deletedAt = new Date('2026-12-01T10:20:30.456Z');
    const cardId = await recordIn(workspaceId, { userId, deletedAt });
    await fixtureClient().query('UPDATE users SET name = $1 WHERE id = $2', [
      'Renamed Owner',
      userId,
    ]);

    const response = await list(owner.token, workspaceId);
    const { items, meta } = expectPage(response);
    expect(items).toEqual([
      { cardId, deletedBy: { userId, name: 'Renamed Owner' }, deletedAt: deletedAt.toISOString() },
    ]);
    expect(meta).toEqual({ nextCursor: null, hasMore: false, limit: 50 });
    // The contract is strict too; this names the keys so a widened contract still fails here.
    const [item] = (response.body as { data: Record<string, unknown>[] }).data;
    expect(Object.keys(item ?? {}).sort()).toEqual(['cardId', 'deletedAt', 'deletedBy']);
    expect(Object.keys(item?.deletedBy ?? {}).sort()).toEqual(['name', 'userId']);
  });

  it('lists only the records of this workspace, and an empty page when there is none', async () => {
    const { owner, workspaceId } = await ownedWorkspace();
    expect(expectPage(await list(owner.token, workspaceId)).items).toEqual([]);
    const other = await ownedWorkspace();
    await recordIn(other.workspaceId);
    expect(expectPage(await list(owner.token, workspaceId)).items).toEqual([]);
  });

  it('pages newest first with full, disjoint pages, and breaks a tie of times by card ID, descending', async () => {
    const { owner, workspaceId } = await ownedWorkspace();
    const oldest = await recordIn(workspaceId, { minutesAgo: 30 });
    const newest = await recordIn(workspaceId, { minutesAgo: 1 });
    const tie = new Date(Date.now() - 10 * 60_000);
    const tied = [
      await recordIn(workspaceId, { deletedAt: tie }),
      await recordIn(workspaceId, { deletedAt: tie }),
    ];
    const expected = [newest, ...tied.sort().reverse(), oldest];
    expect(cardIdsOf(await list(owner.token, workspaceId))).toEqual(expected);

    const pages: string[][] = [];
    let cursor = '';
    for (let round = 0; round < 4; round += 1) {
      const { items, meta } = expectPage(await list(owner.token, workspaceId, `?limit=1${cursor}`));
      pages.push(items.map(({ cardId }) => cardId));
      expect(meta.hasMore).toBe(round < 3);
      cursor = meta.nextCursor === null ? '' : `&cursor=${meta.nextCursor}`;
    }
    expect(pages).toEqual(expected.map((cardId) => [cardId]));
    expect(cursor).toBe('');
  });

  it('orders two records apart by microseconds only by their stored time', async () => {
    const { owner, workspaceId } = await ownedWorkspace();
    const earlier = await recordIn(workspaceId);
    const later = await recordIn(workspaceId);
    // Same millisecond, one microsecond apart; card IDs ordered against the times.
    const [low, high] = [earlier, later].sort();
    await fixtureClient().query(
      `UPDATE card_deletion_records
          SET deleted_at = CASE card_id WHEN $1::uuid THEN timestamptz '2026-12-01 10:00:00.000002+00'
                                        ELSE timestamptz '2026-12-01 10:00:00.000001+00' END
        WHERE card_id IN ($1::uuid, $2::uuid)`,
      [low, high],
    );
    const first = expectPage(await list(owner.token, workspaceId, '?limit=1'));
    expect(first.items.map(({ cardId }) => cardId)).toEqual([low]);
    expect(
      cardIdsOf(await list(owner.token, workspaceId, `?cursor=${first.meta.nextCursor ?? ''}`)),
    ).toEqual([high]);
  });

  it('refuses with 400 on query.cursor a cursor that is no record of this workspace', async () => {
    const { owner, workspaceId } = await ownedWorkspace();
    await recordIn(workspaceId);
    const other = await ownedWorkspace();
    const foreign = await recordIn(other.workspaceId);
    for (const cursor of [uuidv7(), foreign, workspaceId, 'not-an-id']) {
      expectFields(await list(owner.token, workspaceId, `?cursor=${cursor}`), ['query.cursor']);
    }
  });
});
