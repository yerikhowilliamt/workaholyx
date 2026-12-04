// The workspace settings routes through HTTP on real PostgreSQL: `PATCH /workspaces/:workspaceId`
// (name, description, timezone, review policy) and `PATCH /workspaces/:workspaceId/status-labels`.
// Only an effective Workspace Owner writes, never an Organization Owner through organization
// ownership alone (FR-11, FR-41, AC-36). Both take the organization row FOR SHARE, then the
// workspace row FOR UPDATE, and read the caller's authority and the first-card marker under them
// (System Design §4.8.3). A timezone change keeps every deadline instant (FR-38, AC-33); the
// review policy is locked once the first card exists (FR-11, AC-07); labels stay distinct.
import {
  errorEnvelopeSchema,
  statusLabelsSchema,
  successEnvelopeSchema,
} from '@workaholyx/contracts';
import type { Response } from 'supertest';
import type { LockEvent } from '../../src/common/database/transaction';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { waitUntilBlocked } from '../support/barrier';
import {
  insertBoard,
  insertCard,
  insertOrganizationMembership,
  insertWorkspaceMembership,
} from '../support/fixtures';
import {
  account,
  activeWorkspace,
  api,
  as,
  createdWorkspace,
  expectError,
  expectFields,
  expectLimited,
  expectNoSecretLogged,
  expectWorkspace,
  fixtureClient,
  INFO,
  lockWaiterPid,
  logged,
  logMark,
  openClient,
  ownedOrganization,
  recordSecret,
  setupGovernanceApp,
  testDb,
  uniqueWorkspaceName,
  useTransactionHooks,
  verifiedAccount,
  WARN,
  WORKSPACE_ACTOR_STATES,
  type WorkspaceActorState,
  workspaceActorIn,
  workspaceIn,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

const labelsEnvelope = successEnvelopeSchema(statusLabelsSchema);

/** Every field of a successful write's log line: IDs and an outcome, nothing a user typed. */
const LOG_FIELDS = [
  'event',
  'level',
  'msg',
  'organizationId',
  'outcome',
  'pid',
  'requestId',
  'service',
  'time',
  'userId',
  'workspaceId',
].sort();

const update = (token: string, workspaceId: string, body: object) =>
  as(token).patch(`/workspaces/${workspaceId}`).send(body);

const rename = (token: string, workspaceId: string, labels: object) =>
  as(token).patch(`/workspaces/${workspaceId}/status-labels`).send({ labels });

/** A label no other test uses, recorded as a value no log line may hold. */
const uniqueLabel = (): string => recordSecret(`L${uuidv7().slice(-12)}`);

/** The fixed message of an error answer (decided with the code; the frontend may show it). */
function messageOf(response: Response): string | undefined {
  return errorEnvelopeSchema.parse(response.body).errors[0]?.message;
}

/** The labels of a successful label change, after checking the envelope against the contract. */
function expectLabels(response: Response) {
  expect(response.status).toBe(200);
  const body = labelsEnvelope.parse(response.body);
  expect(body).toMatchObject({ errors: null, code: 'OK', status: 200 });
  return body.data;
}

interface Stored {
  /** Every column but `updated_at`, timestamps with their microseconds. */
  readonly row: Record<string, unknown>;
  readonly updatedAt: string;
  readonly labels: Record<string, string>;
}

/** The workspace row and its labels as stored. */
async function stored(workspaceId: string): Promise<Stored> {
  const [found] = await testDb().prisma.$queryRaw<Stored[]>`
    SELECT to_jsonb(w) - 'updated_at' AS row, w.updated_at::text AS "updatedAt",
           (SELECT jsonb_object_agg(l.status::text, l.display_name)
              FROM workspace_status_labels l WHERE l.workspace_id = w.id) AS labels
      FROM workspaces w WHERE w.id = ${workspaceId}::uuid`;
  if (found === undefined) throw new Error('No such workspace.');
  return found;
}

/** Every board of the workspace with its revision, and every card with its deadline as text. */
async function boardsAndCards(workspaceId: string): Promise<unknown[]> {
  return testDb().prisma.$queryRaw<unknown[]>`
    SELECT to_jsonb(b) AS board,
           (SELECT jsonb_agg(jsonb_build_array(c.id, c.due_at::text) ORDER BY c.id)
              FROM cards c WHERE c.board_id = b.id) AS cards
      FROM boards b WHERE b.workspace_id = ${workspaceId}::uuid ORDER BY b.id`;
}

interface OwnedWorkspace {
  readonly organizationId: string;
  readonly workspaceId: string;
  /** The organization's owner, who holds no workspace episode. */
  readonly organizationOwnerToken: string;
  /** An effective Workspace Owner, inserted as a fixture. */
  readonly owner: { readonly token: string; readonly userId: string };
}

/** An ACTIVE fixture workspace (review required, UTC) with an effective Workspace Owner. */
async function ownedWorkspace(): Promise<OwnedWorkspace> {
  const { owner, organization } = await ownedOrganization();
  const workspaceId = await workspaceIn(organization.id, owner.userId);
  const workspaceOwner = await workspaceActorIn(workspaceId, organization.id, 'workspace owner');
  return {
    organizationId: organization.id,
    workspaceId,
    organizationOwnerToken: owner.token,
    owner: workspaceOwner,
  };
}

/** Two boards of the workspace, each with a card due at an instant with microseconds. */
async function boardsWithDeadlines(workspaceId: string, userId: string): Promise<void> {
  for (const dueAt of ['2026-12-24 23:59:59.123456+00', '2027-03-29 01:30:00.000001+00']) {
    const boardId = await insertBoard(fixtureClient(), { workspaceId, createdByUserId: userId });
    const { cardId } = await insertCard(fixtureClient(), {
      boardId,
      workspaceId,
      createdByUserId: userId,
    });
    await fixtureClient().query('UPDATE cards SET due_at = $1 WHERE id = $2', [dueAt, cardId]);
  }
}

/** Sets the first-card marker, as card creation will (FR-11). */
async function markFirstCard(workspaceId: string): Promise<void> {
  await fixtureClient().query(
    'UPDATE workspaces SET first_card_created_at = clock_timestamp() WHERE id = $1',
    [workspaceId],
  );
}

// Who may change the workspace's metadata, timezone, review policy and labels (FR-11, FR-38,
// FR-41, AC-36): only an effective Workspace Owner. No episode that reaches the workspace answers
// 404; a DEACTIVATED episode, a MEMBER role or organization ownership alone 403.
const WRITE: Record<WorkspaceActorState, [number, 'NOT_FOUND' | 'FORBIDDEN' | 'OK']> = {
  none: [404, 'NOT_FOUND'],
  'organization member': [404, 'NOT_FOUND'],
  'deactivated organization member': [404, 'NOT_FOUND'],
  'ended in workspace': [404, 'NOT_FOUND'],
  'deactivated in workspace': [403, 'FORBIDDEN'],
  'deactivated in organization': [403, 'FORBIDDEN'],
  'workspace member': [403, 'FORBIDDEN'],
  'workspace owner': [200, 'OK'],
  'organization owner': [403, 'FORBIDDEN'],
  'other workspace owner': [404, 'NOT_FOUND'],
};

interface Route {
  readonly event: 'workspace.update' | 'workspace.labels';
  /** A write that changes something stored when it succeeds. */
  readonly send: (token: string, workspaceId: string) => Promise<Response>;
  readonly path: (workspaceId: string) => string;
  /** Puts the workspace in a state where `conflict` answers 409 to its owner. */
  readonly prepareConflict: (workspaceId: string) => Promise<void>;
  /** A write the route refuses with 409 once `prepareConflict` ran. */
  readonly conflict: (token: string, workspaceId: string) => Promise<Response>;
  readonly conflictCode: 'REVIEW_POLICY_LOCKED' | 'STATUS_LABEL_TAKEN';
}

const ROUTES: [string, Route][] = [
  [
    'PATCH /workspaces/:workspaceId',
    {
      event: 'workspace.update',
      send: (token, workspaceId) =>
        update(token, workspaceId, { name: uniqueWorkspaceName() }).then((response) => response),
      path: (workspaceId) => `/workspaces/${workspaceId}`,
      prepareConflict: markFirstCard,
      conflict: (token, workspaceId) =>
        update(token, workspaceId, { reviewRequired: false }).then((response) => response),
      conflictCode: 'REVIEW_POLICY_LOCKED',
    },
  ],
  [
    'PATCH /workspaces/:workspaceId/status-labels',
    {
      event: 'workspace.labels',
      send: (token, workspaceId) =>
        rename(token, workspaceId, { TO_DO: uniqueLabel() }).then((response) => response),
      path: (workspaceId) => `/workspaces/${workspaceId}/status-labels`,
      prepareConflict: () => Promise.resolve(),
      conflict: (token, workspaceId) =>
        rename(token, workspaceId, { TO_DO: 'done' }).then((response) => response),
      conflictCode: 'STATUS_LABEL_TAKEN',
    },
  ],
];

describe.each(ROUTES)('%s', (_name, route) => {
  it.each(WORKSPACE_ACTOR_STATES)(
    'answers a caller who is %s as the matrix says',
    async (state) => {
      const { owner, organization } = await ownedOrganization();
      const workspaceId = await workspaceIn(organization.id, owner.userId);
      const caller = await workspaceActorIn(workspaceId, organization.id, state);
      const before = await stored(workspaceId);
      const mark = logMark();
      const response = await route.send(caller.token, workspaceId);
      const [status, code] = WRITE[state];
      const lines = logged(route.event, mark);
      if (code === 'OK') {
        expect(response.status).toBe(200);
        expect(await stored(workspaceId)).not.toEqual(before);
        expect(lines.map((line) => Object.keys(line).sort())).toEqual([LOG_FIELDS]);
        expect(lines[0]).toMatchObject({
          level: INFO,
          outcome: 'OK',
          userId: caller.userId,
          organizationId: organization.id,
          workspaceId,
        });
        return;
      }
      expectError(response, code, status);
      expect(await stored(workspaceId)).toEqual(before);
      expect(lines.map((line) => Object.keys(line).sort())).toEqual([LOG_FIELDS]);
      expect(lines[0]).toMatchObject({
        level: WARN,
        outcome: code,
        userId: caller.userId,
        organizationId: organization.id,
        workspaceId,
      });
    },
  );

  // The caller's authority is decided before the review policy or the labels, so a caller
  // without it never learns the workspace's state from a 409.
  it.each(['none', 'organization member', 'workspace member', 'organization owner'] as const)(
    'answers a caller who is %s as the matrix says, not 409, when the write would conflict',
    async (state) => {
      const { owner, organization } = await ownedOrganization();
      const workspaceId = await workspaceIn(organization.id, owner.userId);
      await route.prepareConflict(workspaceId);
      const caller = await workspaceActorIn(workspaceId, organization.id, state);
      const workspaceOwner = await workspaceActorIn(
        workspaceId,
        organization.id,
        'workspace owner',
      );
      const before = await stored(workspaceId);
      const [status, code] = WRITE[state];
      expectError(
        await route.conflict(caller.token, workspaceId),
        code as 'NOT_FOUND' | 'FORBIDDEN',
        status,
      );
      expectError(await route.conflict(workspaceOwner.token, workspaceId), route.conflictCode, 409);
      expect(await stored(workspaceId)).toEqual(before);
    },
  );

  it('writes only the named workspace', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    const sibling = await workspaceIn(organizationId, owner.userId);
    const foreign = (await ownedWorkspace()).workspaceId;
    const before = [await stored(sibling), await stored(foreign)];
    expect((await route.send(owner.token, workspaceId)).status).toBe(200);
    expect([await stored(sibling), await stored(foreign)]).toEqual(before);
  });

  it('lets an Organization Owner write only through an effective OWNER episode of the workspace', async () => {
    const { owner, organization } = await ownedOrganization();
    const asOwner = await workspaceIn(organization.id, owner.userId);
    const asMember = await workspaceIn(organization.id, owner.userId);
    const asDeactivatedOwner = await workspaceIn(organization.id, owner.userId);
    for (const [workspaceId, role, status] of [
      [asOwner, 'OWNER', 'ACTIVE'],
      [asMember, 'MEMBER', 'ACTIVE'],
      [asDeactivatedOwner, 'OWNER', 'DEACTIVATED'],
    ] as const) {
      await insertWorkspaceMembership(fixtureClient(), {
        workspaceId,
        organizationId: organization.id,
        userId: owner.userId,
        organizationMembershipId: organization.membership.id,
        role,
        status,
        deactivatedAt: status === 'DEACTIVATED' ? new Date() : null,
      });
    }
    expect((await route.send(owner.token, asOwner)).status).toBe(200);
    for (const workspaceId of [asMember, asDeactivatedOwner]) {
      const before = await stored(workspaceId);
      expectError(await route.send(owner.token, workspaceId), 'FORBIDDEN', 403);
      expect(await stored(workspaceId)).toEqual(before);
    }
  });

  it('answers 403 to the Organization Owner of a pending workspace and 404 to its members', async () => {
    const { owner, organization } = await ownedOrganization();
    const pending = await createdWorkspace(owner.token, organization.id);
    const member = await workspaceActorIn(pending.id, organization.id, 'organization member');
    const before = await stored(pending.id);
    expectError(await route.send(owner.token, pending.id), 'FORBIDDEN', 403);
    expectError(await route.send(member.token, pending.id), 'NOT_FOUND', 404);
    expect(await stored(pending.id)).toEqual(before);
  });

  it('answers 404 for an unknown workspace and for one of another organization', async () => {
    const { owner } = await ownedWorkspace();
    const other = await ownedWorkspace();
    const before = await stored(other.workspaceId);
    const mark = logMark();
    expectError(await route.send(owner.token, other.workspaceId), 'NOT_FOUND', 404);
    expectError(await route.send(owner.token, uuidv7()), 'NOT_FOUND', 404);
    expect(await stored(other.workspaceId)).toEqual(before);
    const lines = logged(route.event, mark);
    expect(lines.map((line) => [line.level, line.outcome])).toEqual([
      [WARN, 'NOT_FOUND'],
      [WARN, 'NOT_FOUND'],
    ]);
    // A known workspace names its organization; an unknown one cannot.
    expect(lines.map((line) => Object.keys(line).sort())).toEqual([
      LOG_FIELDS,
      LOG_FIELDS.filter((field) => field !== 'organizationId'),
    ]);
  });

  it('takes the organization row FOR SHARE, then the workspace row FOR UPDATE, also for a refusal', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    const member = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
    const locks: LockEvent[] = [];
    useTransactionHooks({
      beforeLock: (event) => {
        if (event.label === route.event) locks.push(event);
      },
    });
    expect((await route.send(owner.token, workspaceId)).status).toBe(200);
    expectError(await route.send(member.token, workspaceId), 'FORBIDDEN', 403);
    const chain = [
      { level: 'organization', table: 'organizations', ids: [organizationId], mode: 'SHARE' },
      { level: 'workspace', table: 'workspaces', ids: [workspaceId], mode: 'UPDATE' },
    ];
    expect(locks.map(({ level, table, ids, mode }) => ({ level, table, ids, mode }))).toEqual([
      ...chain,
      ...chain,
    ]);
  });

  it('reads the authority under the lock: waits for a deactivation, then answers 403', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    const before = await stored(workspaceId);
    const holder = await openClient();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [organizationId]);
      await holder.query(
        `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now()
          WHERE workspace_id = $1 AND user_id = $2`,
        [workspaceId, owner.userId],
      );
      // supertest sends a request only once it is awaited or then'd.
      const write = route.send(owner.token, workspaceId);
      const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
      expect(wait.waitEventType).toBe('Lock');
      await holder.query('COMMIT');
      expectError(await write, 'FORBIDDEN', 403);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
    expect(await stored(workspaceId)).toEqual(before);
  });

  it('moves no board revision and no deadline', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    await boardsWithDeadlines(workspaceId, owner.userId);
    const before = await boardsAndCards(workspaceId);
    expect(before).toHaveLength(2);
    expect((await route.send(owner.token, workspaceId)).status).toBe(200);
    expect(await boardsAndCards(workspaceId)).toEqual(before);
  });

  it('answers 400 for a malformed ID, 401 without a session and 403 for an unverified email', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    expectFields(await route.send(owner.token, 'not-an-id'), ['params.workspaceId']);
    expectError(
      await api()
        .patch(route.path(workspaceId))
        .send({ name: 'Name', labels: { TO_DO: 'A' } }),
      'UNAUTHENTICATED',
      401,
    );
    // An effective Workspace Owner but for the address: only the email check refuses.
    const unverified = await account();
    const episodeId = await insertOrganizationMembership(fixtureClient(), {
      organizationId,
      userId: unverified.userId,
    });
    await insertWorkspaceMembership(fixtureClient(), {
      workspaceId,
      organizationId,
      userId: unverified.userId,
      organizationMembershipId: episodeId,
      role: 'OWNER',
    });
    const before = await stored(workspaceId);
    expectError(await route.send(unverified.token, workspaceId), 'EMAIL_NOT_VERIFIED', 403);
    expect(await stored(workspaceId)).toEqual(before);
  });
});

describe('PATCH /workspaces/:workspaceId', () => {
  it('changes only the name, and answers the workspace as its read does', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    await fixtureClient().query(
      `UPDATE workspaces SET description = $1, timezone = 'Asia/Jakarta' WHERE id = $2`,
      [recordSecret(`Description ${uuidv7()}`), workspaceId],
    );
    const before = await stored(workspaceId);
    const name = uniqueWorkspaceName();
    const answer = expectWorkspace(await update(owner.token, workspaceId, { name }), 200);
    expect(answer).toEqual(
      expectWorkspace(await as(owner.token).get(`/workspaces/${workspaceId}`), 200),
    );
    const after = await stored(workspaceId);
    expect(after.row).toEqual({ ...before.row, name });
    expect(after.labels).toEqual(before.labels);
    expect(after.updatedAt).not.toBe(before.updatedAt);
    expect(answer).toMatchObject({ name, timezone: 'Asia/Jakarta', reviewRequired: true });
  });

  it('changes the description and the timezone and nothing else, storing the canonical zone', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    const before = await stored(workspaceId);
    const description = recordSecret(`Description ${uuidv7()}`);
    const answer = expectWorkspace(
      await update(owner.token, workspaceId, {
        description: `  ${description}  `,
        timezone: 'US/Pacific',
      }),
      200,
    );
    expect(answer).toMatchObject({ description, timezone: 'America/Los_Angeles' });
    expect((await stored(workspaceId)).row).toEqual({
      ...before.row,
      description,
      timezone: 'America/Los_Angeles',
    });
  });

  it('clears the description with null and with blank text', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    for (const description of [null, ' \n ']) {
      await fixtureClient().query('UPDATE workspaces SET description = $1 WHERE id = $2', [
        'Kept until cleared',
        workspaceId,
      ]);
      expect(
        expectWorkspace(await update(owner.token, workspaceId, { description }), 200).description,
      ).toBeNull();
      expect((await stored(workspaceId)).row.description).toBeNull();
    }
  });

  it('keeps the due instant of every card when the timezone changes', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    await boardsWithDeadlines(workspaceId, owner.userId);
    const before = await boardsAndCards(workspaceId);
    for (const timezone of ['Asia/Jakarta', 'America/Los_Angeles', 'UTC']) {
      expect(
        expectWorkspace(await update(owner.token, workspaceId, { timezone }), 200).timezone,
      ).toBe(timezone);
      expect(await boardsAndCards(workspaceId)).toEqual(before);
    }
  });

  it('changes the review policy both ways before the first card', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    for (const reviewRequired of [false, true, false]) {
      const answer = expectWorkspace(
        await update(owner.token, workspaceId, { reviewRequired }),
        200,
      );
      expect(answer).toMatchObject({ reviewRequired, reviewPolicyLocked: false });
      expect((await stored(workspaceId)).row.review_required).toBe(reviewRequired);
    }
  });

  // Both stored values: a workspace created through the API starts with review disabled.
  it.each([true, false])(
    'answers 409 REVIEW_POLICY_LOCKED and writes no field once the first card exists (stored %p)',
    async (storedPolicy) => {
      const { workspaceId, owner } = await ownedWorkspace();
      await fixtureClient().query('UPDATE workspaces SET review_required = $1 WHERE id = $2', [
        storedPolicy,
        workspaceId,
      ]);
      await markFirstCard(workspaceId);
      const before = await stored(workspaceId);
      const mark = logMark();
      const response = await update(owner.token, workspaceId, {
        name: uniqueWorkspaceName(),
        timezone: 'Asia/Jakarta',
        reviewRequired: !storedPolicy,
      });
      expectError(response, 'REVIEW_POLICY_LOCKED', 409);
      expect(messageOf(response)).toBe('Review policy locked after the first card');
      expect(await stored(workspaceId)).toEqual(before);
      const lines = logged('workspace.update', mark);
      expect(lines.map((line) => [line.level, line.outcome, line.workspaceId])).toEqual([
        [WARN, 'REVIEW_POLICY_LOCKED', workspaceId],
      ]);
      expect(lines.map((line) => Object.keys(line).sort())).toEqual([LOG_FIELDS]);
    },
  );

  it.each([true, false])(
    'accepts the stored policy after the first card, with the other fields (stored %p)',
    async (storedPolicy) => {
      const { workspaceId, owner } = await ownedWorkspace();
      await fixtureClient().query('UPDATE workspaces SET review_required = $1 WHERE id = $2', [
        storedPolicy,
        workspaceId,
      ]);
      await markFirstCard(workspaceId);
      const before = await stored(workspaceId);
      expect(
        expectWorkspace(
          await update(owner.token, workspaceId, { reviewRequired: storedPolicy }),
          200,
        ),
      ).toMatchObject({ reviewRequired: storedPolicy, reviewPolicyLocked: true });
      expect(await stored(workspaceId)).toEqual(before);
      const name = uniqueWorkspaceName();
      expectWorkspace(
        await update(owner.token, workspaceId, { name, reviewRequired: storedPolicy }),
        200,
      );
      expect((await stored(workspaceId)).row).toEqual({ ...before.row, name });
    },
  );

  it('waits for the first-card marker under the workspace lock, then answers 409', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    const holder = await openClient();
    try {
      await holder.query('BEGIN');
      // As card creation will: the workspace row FOR UPDATE, then the marker (System Design §4.8.3).
      await holder.query('SELECT id FROM workspaces WHERE id = $1 FOR UPDATE', [workspaceId]);
      await holder.query(
        'UPDATE workspaces SET first_card_created_at = clock_timestamp() WHERE id = $1',
        [workspaceId],
      );
      const write = update(owner.token, workspaceId, { reviewRequired: false }).then(
        (response) => response,
      );
      const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
      expect(wait.waitEventType).toBe('Lock');
      await holder.query('COMMIT');
      expectError(await write, 'REVIEW_POLICY_LOCKED', 409);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
    const { row } = await stored(workspaceId);
    expect(row.review_required).toBe(true);
    expect(row.first_card_created_at).not.toBeNull();
  });

  it('stamps updated_at with a time read after the lock it waited for', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    const holder = await openClient();
    let released: string | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [organizationId]);
      const write = update(owner.token, workspaceId, { name: uniqueWorkspaceName() }).then(
        (response) => response,
      );
      await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
      const { rows } = await holder.query<{ at: string }>('SELECT clock_timestamp()::text AS at');
      released = rows[0]?.at;
      await holder.query('COMMIT');
      expectWorkspace(await write, 200);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
    // Compared in the database, so the microseconds a JavaScript Date drops still count.
    const [stamp] = await testDb().prisma.$queryRaw<{ afterWait: boolean }[]>`
      SELECT updated_at > ${released}::timestamptz AS "afterWait"
        FROM workspaces WHERE id = ${workspaceId}::uuid`;
    expect(stamp).toEqual({ afterWait: true });
  });

  it('writes nothing for a request that changes no value', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    const description = recordSecret(`Description ${uuidv7()}`);
    await fixtureClient().query('UPDATE workspaces SET description = $1 WHERE id = $2', [
      description,
      workspaceId,
    ]);
    const before = await stored(workspaceId);
    const name = before.row.name as string;
    for (const body of [
      { name, description, timezone: 'UTC', reviewRequired: true },
      { description },
    ]) {
      expectWorkspace(await update(owner.token, workspaceId, body), 200);
      expect(await stored(workspaceId)).toEqual(before);
    }
  });

  it('writes nothing when clearing a description that is already empty', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    const before = await stored(workspaceId);
    expect(before.row.description).toBeNull();
    for (const description of [null, '']) {
      expectWorkspace(await update(owner.token, workspaceId, { description }), 200);
      expect(await stored(workspaceId)).toEqual(before);
    }
  });

  it('answers 400 with the field paths and writes nothing for an invalid body', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    const before = await stored(workspaceId);
    expectFields(await update(owner.token, workspaceId, {}), ['body']);
    expectFields(await update(owner.token, workspaceId, { name: ' ' }), ['body.name']);
    expectFields(await update(owner.token, workspaceId, { timezone: '+07:00' }), ['body.timezone']);
    expectFields(await update(owner.token, workspaceId, { reviewRequired: 'yes' }), [
      'body.reviewRequired',
    ]);
    expectFields(await update(owner.token, workspaceId, { name: 'Name', status: 'ACTIVE' }), [
      'body.status',
    ]);
    expect(await stored(workspaceId)).toEqual(before);
  });
});

describe('PATCH /workspaces/:workspaceId/status-labels', () => {
  it('renames only the named statuses, and the workspace read shows them', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    // An unnamed status with a name of its own, so a reset to the seeded names would show.
    await fixtureClient().query(
      `UPDATE workspace_status_labels SET display_name = 'Backlog'
        WHERE workspace_id = $1 AND status = 'TO_DO'`,
      [workspaceId],
    );
    const before = await stored(workspaceId);
    const review = uniqueLabel();
    const done = uniqueLabel();
    const labels = expectLabels(
      await rename(owner.token, workspaceId, { IN_REVIEW: `  ${review}  `, DONE: done }),
    );
    const expected = { ...before.labels, IN_REVIEW: review, DONE: done };
    expect(labels).toEqual(expected);
    const after = await stored(workspaceId);
    expect(after.labels).toEqual(expected);
    // Labels are the workspace's own rows: the workspace row, its timestamp included, is unchanged.
    expect({ row: after.row, updatedAt: after.updatedAt }).toEqual({
      row: before.row,
      updatedAt: before.updatedAt,
    });
    expect(
      expectWorkspace(await as(owner.token).get(`/workspaces/${workspaceId}`), 200).labels,
    ).toEqual(expected);
  });

  it('answers 409 STATUS_LABEL_TAKEN for a clash in any letter case and writes nothing', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    // A stored label no log line may hold, typed back in another letter case.
    const recorded = uniqueLabel();
    await fixtureClient().query(
      `UPDATE workspace_status_labels SET display_name = $1
        WHERE workspace_id = $2 AND status = 'CANCELLED'`,
      [recorded, workspaceId],
    );
    const before = await stored(workspaceId);
    const mark = logMark();
    for (const labels of [
      { TO_DO: 'in progress' },
      { TO_DO: '  DONE  ' },
      { IN_REVIEW: 'awaiting REVIEW' },
      { TO_DO: 'Same', IN_PROGRESS: 'same' },
      { IN_PROGRESS: recorded.toUpperCase() },
    ]) {
      const response = await rename(owner.token, workspaceId, labels);
      expectError(response, 'STATUS_LABEL_TAKEN', 409);
      expect(messageOf(response)).toBe('Status label already in use');
    }
    expect(await stored(workspaceId)).toEqual(before);
    const lines = logged('workspace.labels', mark);
    expect(lines.map((line) => [line.level, line.outcome])).toEqual(
      Array(5).fill([WARN, 'STATUS_LABEL_TAKEN']),
    );
    expect(lines.map((line) => Object.keys(line).sort())).toEqual(Array(5).fill(LOG_FIELDS));
  });

  it('waits for a concurrent rename under the workspace lock, then answers 409 for its name', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    const holder = await openClient();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM workspaces WHERE id = $1 FOR UPDATE', [workspaceId]);
      await holder.query(
        `UPDATE workspace_status_labels SET display_name = 'Backlog'
          WHERE workspace_id = $1 AND status = 'TO_DO'`,
        [workspaceId],
      );
      const write = rename(owner.token, workspaceId, { IN_PROGRESS: 'backlog' }).then(
        (response) => response,
      );
      const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
      expect(wait.waitEventType).toBe('Lock');
      await holder.query('COMMIT');
      expectError(await write, 'STATUS_LABEL_TAKEN', 409);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
    expect((await stored(workspaceId)).labels).toMatchObject({
      TO_DO: 'Backlog',
      IN_PROGRESS: 'In Progress',
    });
  });

  it('leaves a label row untouched when its name does not change', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    // xmin changes whenever PostgreSQL writes a new version of the row.
    const versions = async () =>
      Object.fromEntries(
        (
          await testDb().prisma.$queryRaw<{ status: string; version: string }[]>`
            SELECT status::text AS status, xmin::text AS version
              FROM workspace_status_labels WHERE workspace_id = ${workspaceId}::uuid`
        ).map((row) => [row.status, row.version]),
      );
    const before = await versions();
    expectLabels(await rename(owner.token, workspaceId, { TO_DO: 'To Do', DONE: uniqueLabel() }));
    const after = await versions();
    expect(after.TO_DO).toBe(before.TO_DO);
    expect(after.DONE).not.toBe(before.DONE);
  });

  it('takes a name freed in the same request, and another letter case of its own name', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    expect(
      expectLabels(await rename(owner.token, workspaceId, { TO_DO: 'Done', DONE: 'Finished' })),
    ).toMatchObject({ TO_DO: 'Done', DONE: 'Finished' });
    expect(expectLabels(await rename(owner.token, workspaceId, { TO_DO: 'DONE' }))).toMatchObject({
      TO_DO: 'DONE',
    });
    // A change of letter case alone is a change: it is stored, not skipped as unchanged.
    expect((await stored(workspaceId)).labels).toMatchObject({ TO_DO: 'DONE', DONE: 'Finished' });
  });

  it('renames a review label while review is disabled', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    expectWorkspace(await update(owner.token, workspaceId, { reviewRequired: false }), 200);
    const label = uniqueLabel();
    expect(
      expectLabels(await rename(owner.token, workspaceId, { AWAITING_REVIEW: label })),
    ).toMatchObject({ AWAITING_REVIEW: label });
  });

  it('answers 400 with the field paths and writes nothing for an invalid body', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    const before = await stored(workspaceId);
    expectFields(await rename(owner.token, workspaceId, { TO_DO: '  ' }), ['body.labels.TO_DO']);
    expectFields(await rename(owner.token, workspaceId, { DONE: 'x'.repeat(41) }), [
      'body.labels.DONE',
    ]);
    expectFields(await rename(owner.token, workspaceId, {}), ['body.labels']);
    expectFields(await rename(owner.token, workspaceId, { TO_DO: 'Backlog', BACKLOG: 'Backlog' }), [
      'body.labels.BACKLOG',
    ]);
    expect(await stored(workspaceId)).toEqual(before);
  });
});

it('allows 120 workspace writes per account in an hour across both routes, then answers 429', async () => {
  const { workspaceId, owner } = await ownedWorkspace();
  for (let attempt = 0; attempt < 60; attempt += 1) {
    expect(
      (await update(owner.token, workspaceId, { name: `Name ${String(attempt)}` })).status,
    ).toBe(200);
    expect(
      (await rename(owner.token, workspaceId, { TO_DO: `Label ${String(attempt)}` })).status,
    ).toBe(200);
  }
  const before = await stored(workspaceId);
  expectLimited(await update(owner.token, workspaceId, { name: 'One too many' }), 3600);
  expectLimited(await rename(owner.token, workspaceId, { TO_DO: 'One too many' }), 3600);
  expect(await stored(workspaceId)).toEqual(before);
});

it('bootstraps through the API, then lets only the first Workspace Owner change the settings', async () => {
  const { owner, workspace, workspaceOwner } = await activeWorkspace();
  expectError(await update(owner.token, workspace.id, { reviewRequired: true }), 'FORBIDDEN', 403);
  expect(
    expectWorkspace(
      await update(workspaceOwner.token, workspace.id, { reviewRequired: true }),
      200,
    ),
  ).toMatchObject({ reviewRequired: true, membership: { role: 'OWNER', status: 'ACTIVE' } });
});

it('never logs an email address, a workspace name or description, a label, a password, a token or a cookie', async () => {
  // At least one account and one log line of every kind before the check.
  await verifiedAccount();
  expectNoSecretLogged();
});
