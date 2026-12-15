// The metadata edit through HTTP on real PostgreSQL: `PATCH /cards/:cardId` (FR-15, AC-12). Only
// an effective Workspace Owner edits the title, description, due time and priority, only in To Do
// and In Progress, on an active board; ownership does not unlock the later statuses. One
// METADATA_EDITED change keeps the before and after value of each changed field, the due time as
// a UTC instant (ERD §2.3). An edit based on an older version runs when no change since wrote a
// field it names, and refreshes when a status change since locked the fields (System Design
// §4.8.2). Refusals decided under the locks are the operation's stored outcome.
import {
  boardSummarySchema,
  cardCommandResultSchema,
  cardDetailSchema,
  type ErrorCode,
  successEnvelopeSchema,
} from '@workaholyx/contracts';
import type { Response } from 'supertest';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { CARD_PATHS, type PathLock } from '../support/card-paths';
import { cardContextRef, insertBoard } from '../support/fixtures';
import {
  account,
  api,
  as,
  expectError,
  expectRecorded,
  expectFields,
  expectLimited,
  expectNoSecretLogged,
  fixtureClient,
  INFO,
  logged,
  logMark,
  ownedWorkspace,
  rateLimiter,
  recordSecret,
  setupGovernanceApp,
  testDb,
  uniqueBoardName,
  useTransactionHooks,
  verifierOf,
  WARN,
  WORKSPACE_ACTOR_STATES,
  type WorkspaceActor,
  type WorkspaceActorState,
  workspaceActorIn,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

const resultEnvelope = successEnvelopeSchema(cardCommandResultSchema);
const detailEnvelope = successEnvelopeSchema(cardDetailSchema);
const summaryEnvelope = successEnvelopeSchema(boardSummarySchema);

type Step = 'start' | 'submit' | 'complete' | 'begin-review' | 'request-revision' | 'approve';

interface Setup {
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly boardId: string;
  /** An effective Workspace Owner, eligible to review, assigned to nothing unless a test says so. */
  readonly owner: WorkspaceActor;
  readonly assignee: WorkspaceActor;
  readonly reviewer: WorkspaceActor;
}

const makeEligible = (actor: WorkspaceActor) =>
  fixtureClient().query('UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1', [
    actor.workspaceEpisodeId,
  ]);

async function setup(): Promise<Setup> {
  const { organizationId, workspaceId, owner } = await ownedWorkspace();
  await makeEligible(owner);
  const assignee = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  const reviewer = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  await makeEligible(reviewer);
  const boardId = await insertBoard(fixtureClient(), {
    workspaceId,
    createdByUserId: owner.userId,
    name: uniqueBoardName(),
  });
  return { organizationId, workspaceId, boardId, owner, assignee, reviewer };
}

function expectResult(response: Response): { cardId: string; version: number } {
  expect(response.status).toBe(200);
  const parsed = resultEnvelope.parse(response.body);
  expect(parsed).toMatchObject({ errors: null, code: 'OK', status: 200 });
  return parsed.data;
}

const TITLE = 'Original title';
const DESCRIPTION = 'Original description';
const DUE_AT = '2027-01-10T10:00:00.000Z';

/** A card with every field set, created by the owner through the API. */
async function newCard(s: Setup, assigneeUserId = s.assignee.userId): Promise<string> {
  const response = await as(s.owner.token).post(`/boards/${s.boardId}/cards`).send({
    operationId: uuidv7(),
    title: TITLE,
    description: DESCRIPTION,
    dueAt: DUE_AT,
    priority: 'NORMAL',
    assigneeUserId,
    reviewerUserId: s.reviewer.userId,
  });
  return expectResult(response).cardId;
}

const editBody = (expectedVersion: number, fields: object): Record<string, unknown> => ({
  operationId: uuidv7(),
  expectedVersion,
  ...fields,
});

const contextRefs = new Map<string, string>();

/**
 * `body` with the card token its sender would hold: the session's own user, at the version the
 * body is based on (the server refuses a token for another version). A client that repeats an
 * operation resends the same body, token included, so the token is made once per operation, user
 * and version.
 */
async function withContext(token: string, cardId: string, body: object): Promise<object> {
  const { rows } = await fixtureClient().query<{ id: string }>(
    'SELECT user_id AS id FROM sessions WHERE token_verifier = $1',
    [verifierOf(token)],
  );
  const actorId = rows[0]?.id ?? uuidv7();
  const { operationId, expectedVersion } = body as {
    operationId?: unknown;
    expectedVersion?: unknown;
  };
  const version =
    typeof expectedVersion === 'number' && Number.isInteger(expectedVersion) && expectedVersion >= 0
      ? expectedVersion
      : undefined;
  const key = `${String(operationId)}|${actorId}|${cardId}|${String(version)}`;
  const contextRef =
    contextRefs.get(key) ?? (await cardContextRef(fixtureClient(), actorId, cardId, { version }));
  contextRefs.set(key, contextRef);
  return { contextRef, ...body };
}

const edit = async (token: string, cardId: string, body: object) =>
  as(token)
    .patch(`/cards/${cardId}`)
    .send(await withContext(token, cardId, body));

/** Takes FR-16 steps in order, each by the holder of its assignment, at the current version. */
async function walk(s: Setup, cardId: string, steps: readonly Step[], assignee = s.assignee) {
  for (const step of steps) {
    const { version } = await cardRow(cardId);
    const reviewStep = ['begin-review', 'request-revision', 'approve'].includes(step);
    const text =
      step === 'submit' || step === 'complete'
        ? { workSummary: recordSecret(`Summary ${uuidv7()}`) }
        : step === 'request-revision'
          ? { reason: recordSecret(`Revision ${uuidv7()}`) }
          : {};
    const actor = reviewStep ? s.reviewer : assignee;
    expectResult(
      await as(actor.token)
        .post(`/cards/${cardId}/${step}`)
        .send(
          await withContext(actor.token, cardId, {
            operationId: uuidv7(),
            expectedVersion: version,
            ...text,
          }),
        ),
    );
  }
}

interface CardRow {
  readonly title: string;
  readonly description: string | null;
  readonly dueAt: string | null;
  readonly priority: string;
  readonly status: string;
  readonly version: number;
}

async function cardRow(cardId: string): Promise<CardRow> {
  const [row] = await testDb().prisma.$queryRaw<
    (Omit<CardRow, 'dueAt'> & { dueAt: Date | null })[]
  >`
    SELECT title, description, due_at AS "dueAt", priority::text AS priority,
           status::text AS status, version::integer AS version
      FROM cards WHERE id = ${cardId}::uuid`;
  if (row === undefined) throw new Error('No such card.');
  return { ...row, dueAt: row.dueAt?.toISOString() ?? null };
}

interface Field {
  readonly field: string;
  readonly before: unknown;
  readonly after: unknown;
}

interface ChangeRow {
  readonly id: string;
  readonly type: string;
  readonly actor: string;
  readonly fromStatus: string | null;
  readonly toStatus: string | null;
  readonly base: number;
  readonly result: number;
  readonly window: number;
  readonly fields: Field[];
}

async function changesOf(cardId: string): Promise<ChangeRow[]> {
  return testDb().prisma.$queryRaw<ChangeRow[]>`
    SELECT ch.id, ch.change_type::text AS type, ch.actor_user_id AS actor,
           ch.from_status::text AS "fromStatus", ch.to_status::text AS "toStatus",
           ch.base_card_version::integer AS base, ch.resulting_card_version::integer AS result,
           extract(epoch FROM ch.dispute_closes_at - ch.persisted_at)::integer AS window,
           COALESCE((SELECT jsonb_agg(jsonb_build_object('field', f.field, 'before', f.before_value,
                                                         'after', f.after_value)
                                      ORDER BY f.field)
                       FROM card_field_changes f WHERE f.change_id = ch.id), '[]') AS fields
      FROM card_changes ch WHERE ch.card_id = ${cardId}::uuid ORDER BY ch.sequence`;
}

async function boardRevision(boardId: string): Promise<number | undefined> {
  const [board] = await testDb().prisma.$queryRaw<{ revision: number }[]>`
    SELECT board_revision::integer AS revision FROM boards WHERE id = ${boardId}::uuid`;
  return board?.revision;
}

async function jobsOf(cardId: string): Promise<{ payload: unknown }[]> {
  return testDb().prisma.$queryRaw`
    SELECT payload FROM jobs WHERE payload ->> 'cardId' = ${cardId} ORDER BY created_at`;
}

/** Everything a refused or unauthorized command must leave as it was. */
async function stateOf(s: Setup, cardId: string): Promise<unknown> {
  return {
    card: await cardRow(cardId),
    changes: await changesOf(cardId),
    revision: await boardRevision(s.boardId),
    jobs: (await jobsOf(cardId)).length,
  };
}

async function receiptOf(operationId: unknown): Promise<Record<string, unknown> | undefined> {
  const [row] = await testDb().prisma.$queryRaw<Record<string, unknown>[]>`
    SELECT actor_user_id AS "actorUserId", command_type AS "commandType",
           target_type AS "targetType", target_id AS "targetId", card_id AS "cardId",
           status::text AS status, outcome_code AS "outcomeCode", result_ref AS "resultRef"
      FROM operation_receipts WHERE id = ${String(operationId)}::uuid`;
  return row;
}

/** Applies an edit at the card's current version and returns its last change. */
async function editNow(s: Setup, cardId: string, fields: object): Promise<ChangeRow | undefined> {
  const { version } = await cardRow(cardId);
  expectResult(await edit(s.owner.token, cardId, editBody(version, fields)));
  return (await changesOf(cardId)).at(-1);
}

describe('an edit records the before and after value of each changed field (FR-15, AC-12)', () => {
  it.each([
    ['title', { title: 'New title' }, [{ field: 'TITLE', before: TITLE, after: 'New title' }]],
    [
      'description',
      { description: 'New description' },
      [{ field: 'DESCRIPTION', before: DESCRIPTION, after: 'New description' }],
    ],
    [
      'due time, sent with an offset and recorded in UTC',
      { dueAt: '2027-02-01T17:00:00+07:00' },
      [{ field: 'DUE_AT', before: DUE_AT, after: '2027-02-01T10:00:00.000Z' }],
    ],
    ['priority', { priority: 'HIGH' }, [{ field: 'PRIORITY', before: 'NORMAL', after: 'HIGH' }]],
    [
      'every field together',
      { title: 'T2', description: 'D2', dueAt: '2027-03-01T00:00:00Z', priority: 'LOW' },
      // In the order of the card_field type (ERD §2.8).
      [
        { field: 'TITLE', before: TITLE, after: 'T2' },
        { field: 'DESCRIPTION', before: DESCRIPTION, after: 'D2' },
        { field: 'DUE_AT', before: DUE_AT, after: '2027-03-01T00:00:00.000Z' },
        { field: 'PRIORITY', before: 'NORMAL', after: 'LOW' },
      ],
    ],
  ])('edits the %s', async (_, fields, rows) => {
    const s = await setup();
    const cardId = await newCard(s);
    const body = editBody(0, fields);
    expect(expectResult(await edit(s.owner.token, cardId, body))).toEqual({ cardId, version: 1 });
    expect((await changesOf(cardId)).at(-1)).toMatchObject({
      type: 'METADATA_EDITED',
      actor: s.owner.userId,
      fromStatus: null,
      toStatus: null,
      base: 0,
      result: 1,
      window: 168 * 3600 + 60,
      fields: rows,
    });
    const after = Object.fromEntries(
      rows.map(({ field, after: value }) => [
        { TITLE: 'title', DESCRIPTION: 'description', DUE_AT: 'dueAt', PRIORITY: 'priority' }[
          field
        ] ?? field,
        value,
      ]),
    );
    expect(await cardRow(cardId)).toEqual({
      title: TITLE,
      description: DESCRIPTION,
      dueAt: DUE_AT,
      priority: 'NORMAL',
      status: 'TO_DO',
      version: 1,
      ...after,
    });
    expect(await receiptOf(body.operationId)).toEqual({
      actorUserId: s.owner.userId,
      commandType: 'card.edit-metadata',
      targetType: 'card',
      targetId: cardId,
      cardId,
      status: 'APPLIED',
      outcomeCode: 'OK',
      resultRef: { cardId, version: 1 },
    });
    const change = (await changesOf(cardId)).at(-1);
    expect((await jobsOf(cardId)).at(-1)).toEqual({ payload: { changeId: change?.id, cardId } });
  });

  it('edits a card in progress, and the owner assigned as the assignee may edit too', async () => {
    const s = await setup();
    const cardId = await newCard(s, s.owner.userId);
    await walk(s, cardId, ['start'], s.owner);
    expect((await editNow(s, cardId, { title: 'In progress' }))?.fields).toEqual([
      { field: 'TITLE', before: TITLE, after: 'In progress' },
    ]);
  });

  it('clears the description and the due time; their after values are empty', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    expect((await editNow(s, cardId, { description: null, dueAt: null }))?.fields).toEqual([
      { field: 'DESCRIPTION', before: DESCRIPTION, after: null },
      { field: 'DUE_AT', before: DUE_AT, after: null },
    ]);
    expect(await cardRow(cardId)).toMatchObject({ description: null, dueAt: null });
    // And sets them again from empty.
    expect((await editNow(s, cardId, { description: 'Back' }))?.fields).toEqual([
      { field: 'DESCRIPTION', before: null, after: 'Back' },
    ]);
  });

  it('a field sent with its current value is not a change', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    // The same instant with another offset is the same due time.
    const change = await editNow(s, cardId, {
      title: TITLE,
      dueAt: '2027-01-10T17:00:00+07:00',
      priority: 'HIGH',
    });
    expect(change?.fields).toEqual([{ field: 'PRIORITY', before: 'NORMAL', after: 'HIGH' }]);
  });

  it('refuses an edit that changes nothing with CARD_UNCHANGED, stores it and changes nothing', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const before = await stateOf(s, cardId);
    const body = editBody(0, {
      title: TITLE,
      description: DESCRIPTION,
      dueAt: DUE_AT,
      priority: 'NORMAL',
    });
    expectError(await edit(s.owner.token, cardId, body), 'CARD_UNCHANGED', 409);
    expect(await receiptOf(body.operationId)).toMatchObject({
      status: 'REJECTED',
      outcomeCode: 'CARD_UNCHANGED',
      resultRef: null,
    });
    expect(await stateOf(s, cardId)).toEqual(before);
  });

  it('advances boardRevision unless only the description changed', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const start = (await boardRevision(s.boardId)) ?? 0;
    await editNow(s, cardId, { description: 'Only the description' });
    expect(await boardRevision(s.boardId)).toBe(start);
    expect((await cardRow(cardId)).version).toBe(1);
    // A description sent with a changed title: the title advances it.
    await editNow(s, cardId, { description: 'Again', title: 'Visible' });
    expect(await boardRevision(s.boardId)).toBe(start + 1);
    // A description sent unchanged with a changed priority.
    await editNow(s, cardId, { description: 'Again', priority: 'HIGH' });
    expect(await boardRevision(s.boardId)).toBe(start + 2);
    await editNow(s, cardId, { dueAt: null });
    expect(await boardRevision(s.boardId)).toBe(start + 3);
    // A changed description sent with its current title and priority: only the description changed.
    const change = await editNow(s, cardId, {
      description: 'Last',
      title: 'Visible',
      priority: 'HIGH',
    });
    expect(change?.fields).toEqual([{ field: 'DESCRIPTION', before: 'Again', after: 'Last' }]);
    expect(await boardRevision(s.boardId)).toBe(start + 3);
  });

  it('keeps the revision indicator and the status of a card under revision', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(s, cardId, ['start', 'submit', 'begin-review', 'request-revision']);
    await editNow(s, cardId, { title: 'Revised' });
    const [row] = await testDb().prisma.$queryRaw<{ status: string; revision: boolean }[]>`
      SELECT status::text AS status, revision_requested AS revision FROM cards
       WHERE id = ${cardId}::uuid`;
    expect(row).toEqual({ status: 'IN_PROGRESS', revision: true });
  });

  // A lone UTF-16 surrogate is not valid Unicode: the card and its history store U+FFFD in its
  // place, as card creation does, and a resend of the same text is not a change.
  it.each(
    [
      ['a high surrogate', 'Broken \uD800 text', 'Broken \uFFFD text'],
      ['a low surrogate', 'Broken \uDC00 text', 'Broken \uFFFD text'],
      ['a reversed pair', 'Broken \uDC00\uD800 text', 'Broken \uFFFD\uFFFD text'],
    ].flatMap(([form, text, stored]) => [
      ['title', form, 'TITLE', TITLE, text, stored],
      ['description', form, 'DESCRIPTION', DESCRIPTION, text, stored],
    ]),
  )(
    'stores a %s with %s as U+FFFD in the card and the field row',
    async (key, _form, field, before, text, stored) => {
      const s = await setup();
      const cardId = await newCard(s);
      const change = await editNow(s, cardId, { [key]: text });
      expect(change?.fields).toEqual([{ field, before, after: stored }]);
      expect((await cardRow(cardId))[key as 'title' | 'description']).toBe(stored);
      const body = editBody(1, { [key]: text });
      expectError(await edit(s.owner.token, cardId, body), 'CARD_UNCHANGED', 409);
    },
  );

  // A due time at either edge of the bound reads back unchanged through both reads.
  it.each([
    ['9999-12-31T23:59:59.999Z', '9999-12-31T23:59:59.999Z'],
    ['0001-01-01T00:00:00Z', '0001-01-01T00:00:00.000Z'],
  ])(
    'sets the due time %s and reads it back in the detail and the summary',
    async (dueAt, read) => {
      const s = await setup();
      const cardId = await newCard(s);
      expect((await editNow(s, cardId, { dueAt }))?.fields).toEqual([
        { field: 'DUE_AT', before: DUE_AT, after: read },
      ]);
      const detail = await as(s.owner.token).get(`/cards/${cardId}`);
      expect(detailEnvelope.parse(detail.body).data.dueAt).toBe(read);
      const summary = summaryEnvelope.parse(
        (await as(s.owner.token).get(`/boards/${s.boardId}`)).body,
      );
      const card = summary.data.columns
        .flatMap((column) => column.cards)
        .find((c) => c.id === cardId);
      expect(card?.dueAt).toBe(read);
    },
  );

  it.each(['0000-01-01T00:00:00Z', '2027-01-10T10:00:00.0001Z', '2027-01-10T10:00:00+16:00'])(
    'refuses the due time %s with 400 on body.dueAt and stores nothing',
    async (dueAt) => {
      const s = await setup();
      const cardId = await newCard(s);
      const body = editBody(0, { dueAt });
      expectFields(await edit(s.owner.token, cardId, body), ['body.dueAt']);
      expect(await receiptOf(body.operationId)).toBeUndefined();
    },
  );

  it('refuses a body that names no field, a blank title and an unknown field', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const before = await stateOf(s, cardId);
    expectFields(await edit(s.owner.token, cardId, editBody(0, {})), ['body']);
    expectFields(await edit(s.owner.token, cardId, editBody(0, { title: ' ' })), ['body.title']);
    expectFields(await edit(s.owner.token, cardId, editBody(0, { title: null })), ['body.title']);
    expect((await edit(s.owner.token, cardId, editBody(0, { status: 'DONE' }))).status).toBe(400);
    expect(await stateOf(s, cardId)).toEqual(before);
  });
});

describe('the field lock (FR-15, AC-12)', () => {
  const LOCKED: [string, Step[]][] = [
    ['AWAITING_REVIEW', ['start', 'submit']],
    ['IN_REVIEW', ['start', 'submit', 'begin-review']],
    ['DONE', ['start', 'submit', 'begin-review', 'approve']],
  ];

  it.each(LOCKED)(
    'refuses an edit in %s with CARD_FIELDS_LOCKED, stores it and changes nothing',
    async (_, steps) => {
      const s = await setup();
      const cardId = await newCard(s);
      await walk(s, cardId, steps);
      const before = await stateOf(s, cardId);
      const body = editBody((await cardRow(cardId)).version, { title: 'Late' });
      expectError(await edit(s.owner.token, cardId, body), 'CARD_FIELDS_LOCKED', 409);
      expect(await receiptOf(body.operationId)).toMatchObject({
        status: 'REJECTED',
        outcomeCode: 'CARD_FIELDS_LOCKED',
      });
      expect(await stateOf(s, cardId)).toEqual(before);
    },
  );

  it('refuses an edit of a cancelled card with CARD_FIELDS_LOCKED', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    expectResult(
      await as(s.owner.token)
        .post(`/cards/${cardId}/cancel`)
        .send(
          await withContext(s.owner.token, cardId, {
            operationId: uuidv7(),
            expectedVersion: 0,
            reason: recordSecret(`Stop ${uuidv7()}`),
          }),
        ),
    );
    expectError(
      await edit(s.owner.token, cardId, editBody(1, { priority: 'HIGH' })),
      'CARD_FIELDS_LOCKED',
      409,
    );
  });

  it('ownership does not unlock review: the owner assigned to the card is refused as well', async () => {
    const s = await setup();
    const cardId = await newCard(s, s.owner.userId);
    await walk(s, cardId, ['start', 'submit'], s.owner);
    expectError(
      await edit(s.owner.token, cardId, editBody(2, { title: 'Late' })),
      'CARD_FIELDS_LOCKED',
      409,
    );
  });

  it('checks the lock before the change: an unchanged edit of a locked card is CARD_FIELDS_LOCKED', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(s, cardId, ['start', 'submit']);
    expectError(
      await edit(s.owner.token, cardId, editBody(2, { title: TITLE })),
      'CARD_FIELDS_LOCKED',
      409,
    );
  });
});

// An overlap with a change that can still be disputed is recorded, not refreshed (step 4).
describe('an edit based on an older version (System Design §4.8.2)', () => {
  it('a title edit applies after a priority edit and is recorded after a title edit', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    expectResult(await edit(s.owner.token, cardId, editBody(0, { priority: 'HIGH' })));
    expectResult(await edit(s.owner.token, cardId, editBody(0, { title: 'From base 0' })));
    expect((await changesOf(cardId)).at(-1)).toMatchObject({ base: 0, result: 2 });
    expect(await cardRow(cardId)).toMatchObject({ title: 'From base 0', priority: 'HIGH' });

    const before = (await stateOf(s, cardId)) as { revision: number };
    const body = editBody(1, { title: 'Overlaps' });
    expectRecorded(await edit(s.owner.token, cardId, body));
    expect(await receiptOf(body.operationId)).toMatchObject({ outcomeCode: 'DISPUTE_RECORDED' });
    expect(await stateOf(s, cardId)).toEqual({ ...before, revision: before.revision + 1 });
  });

  it('records a field it names even when it sends that field unchanged', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    expectResult(await edit(s.owner.token, cardId, editBody(0, { title: 'Other' })));
    expectRecorded(
      await edit(s.owner.token, cardId, editBody(0, { title: 'Other', priority: 'HIGH' })),
    );
  });

  it('an edit based before a submission is recorded: the submission locked the fields', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(s, cardId, ['start', 'submit']);
    const before = (await stateOf(s, cardId)) as { revision: number };
    const body = editBody(1, { title: 'Too late' });
    expectRecorded(await edit(s.owner.token, cardId, body));
    expect(await receiptOf(body.operationId)).toMatchObject({ outcomeCode: 'DISPUTE_RECORDED' });
    expect(await stateOf(s, cardId)).toEqual({ ...before, revision: before.revision + 1 });
  });

  // The submission's change writes the status only, so once a revision request unlocks the fields
  // the later edit overlaps nothing it writes: it applies, based on its own version (plan D3).
  it('an edit based before a submission applies after the card came back for revision', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(s, cardId, ['start', 'submit', 'begin-review', 'request-revision']);
    expect(await cardRow(cardId)).toMatchObject({ status: 'IN_PROGRESS', version: 4 });
    const body = editBody(1, { title: 'From before the submission' });
    expect(expectResult(await edit(s.owner.token, cardId, body))).toEqual({ cardId, version: 5 });
    expect((await changesOf(cardId)).at(-1)).toMatchObject({
      type: 'METADATA_EDITED',
      base: 1,
      result: 5,
    });
    expect(await cardRow(cardId)).toMatchObject({ title: 'From before the submission' });
    expect(await receiptOf(body.operationId)).toMatchObject({ status: 'APPLIED' });
  });

  // The version 3 base sits inside the lock (In Review): the fields are judged on the card's
  // current status, and the base only picks the refusal code (plan D3).
  it('an edit based inside the lock applies once the card is back for revision', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(s, cardId, ['start', 'submit', 'begin-review']);
    const body = editBody(3, { priority: 'HIGH' });
    expectError(await edit(s.owner.token, cardId, body), 'CARD_FIELDS_LOCKED', 409);
    await walk(s, cardId, ['request-revision']);
    const retry = editBody(3, { priority: 'HIGH' });
    expect(expectResult(await edit(s.owner.token, cardId, retry))).toEqual({ cardId, version: 5 });
    expect((await changesOf(cardId)).at(-1)).toMatchObject({
      type: 'METADATA_EDITED',
      base: 3,
      result: 5,
    });
  });

  // System Design §4.8.1: the anchor is the last statement before COMMIT. PostgreSQL records, in
  // each row version, the transaction (xmin) and the statement (cmin) that wrote it.
  it('anchors the METADATA_EDITED change in the last statement of the transaction', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const body = editBody(0, { title: 'Anchored title' });
    expectResult(await edit(s.owner.token, cardId, body));
    const rows = await testDb().prisma.$queryRaw<{ name: string; tx: string; statement: number }[]>`
      SELECT 'change' AS name, xmin::text AS tx, cmin::text::int AS statement
        FROM card_changes WHERE card_id = ${cardId}::uuid AND change_type = 'METADATA_EDITED'
      UNION ALL SELECT 'receipt', xmin::text, cmin::text::int
        FROM operation_receipts WHERE id = ${String(body.operationId)}::uuid
      UNION ALL SELECT 'card', xmin::text, cmin::text::int FROM cards WHERE id = ${cardId}::uuid
      UNION ALL SELECT 'job', j.xmin::text, j.cmin::text::int
        FROM jobs j JOIN card_changes ch ON ch.id::text = j.payload ->> 'changeId'
       WHERE ch.card_id = ${cardId}::uuid AND ch.change_type = 'METADATA_EDITED'
      UNION ALL SELECT 'field', f.xmin::text, f.cmin::text::int
        FROM card_field_changes f JOIN card_changes ch ON ch.id = f.change_id
       WHERE ch.card_id = ${cardId}::uuid AND ch.change_type = 'METADATA_EDITED'
      UNION ALL SELECT 'board', xmin::text, cmin::text::int FROM boards WHERE id = ${s.boardId}::uuid`;
    expect(rows.map((row) => row.name).sort()).toEqual(
      ['board', 'card', 'change', 'field', 'job', 'receipt'].sort(),
    );
    expect(new Set(rows.map((row) => row.tx)).size).toBe(1);
    const anchor = rows.find((row) => row.name === 'change')?.statement ?? -1;
    for (const row of rows.filter((other) => other.name !== 'change')) {
      // The card takes the anchored time in the anchor statement itself.
      const limit = row.name === 'card' ? anchor : anchor - 1;
      expect({ name: row.name, before: row.statement <= limit }).toEqual({
        name: row.name,
        before: true,
      });
    }
  });

  it('an edit based before a start applies: the fields stay editable in progress', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(s, cardId, ['start']);
    expectResult(await edit(s.owner.token, cardId, editBody(0, { title: 'Still open' })));
    expect((await changesOf(cardId)).at(-1)).toMatchObject({
      type: 'METADATA_EDITED',
      base: 0,
      result: 2,
    });
  });

  it('an edit based on a version that was already locked answers CARD_FIELDS_LOCKED', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(s, cardId, ['start', 'submit', 'begin-review']);
    expectError(
      await edit(s.owner.token, cardId, editBody(2, { title: 'Locked at base' })),
      'CARD_FIELDS_LOCKED',
      409,
    );
  });

  it('a submission based before a title edit is recorded: it locks what the edit wrote', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(s, cardId, ['start']);
    expectResult(await edit(s.owner.token, cardId, editBody(1, { title: 'Edited' })));
    expectRecorded(
      await as(s.assignee.token)
        .post(`/cards/${cardId}/submit`)
        .send(
          await withContext(s.assignee.token, cardId, {
            operationId: uuidv7(),
            expectedVersion: 1,
            workSummary: recordSecret(`Work ${uuidv7()}`),
          }),
        ),
    );
    expect((await cardRow(cardId)).status).toBe('IN_PROGRESS');
  });

  it('refreshes an expected version the card never had', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    expectError(
      await edit(s.owner.token, cardId, editBody(1, { title: 'Ahead' })),
      'STALE_REFRESH',
      409,
    );
  });

  it('checks the authority before the version: a stale member gets 403', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    expectError(
      await edit(s.assignee.token, cardId, editBody(9, { title: 'Mine' })),
      'FORBIDDEN',
      403,
    );
  });

  it('checks the version before the field lock: a locked card at a version it never had refreshes', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await walk(s, cardId, ['start', 'submit']);
    expectError(
      await edit(s.owner.token, cardId, editBody(5, { title: 'Ahead' })),
      'STALE_REFRESH',
      409,
    );
  });

  it('checks the version before the change: an unchanged edit that overlaps is recorded', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    expectResult(await edit(s.owner.token, cardId, editBody(0, { title: 'Other' })));
    expectRecorded(await edit(s.owner.token, cardId, editBody(0, { title: 'Other' })));
  });
});

describe('every caller of the authorization matrix', () => {
  const MATRIX: Record<WorkspaceActorState, [number, ErrorCode | 'OK', boolean]> = {
    none: [404, 'NOT_FOUND', false],
    'organization member': [404, 'NOT_FOUND', false],
    'deactivated organization member': [404, 'NOT_FOUND', false],
    'ended in workspace': [404, 'NOT_FOUND', false],
    'deactivated in workspace': [403, 'FORBIDDEN', false],
    'deactivated in organization': [403, 'FORBIDDEN', false],
    'workspace member': [403, 'FORBIDDEN', true],
    'workspace owner': [200, 'OK', true],
    'organization owner': [403, 'FORBIDDEN', true],
    'other workspace owner': [404, 'NOT_FOUND', false],
  };

  it.each(WORKSPACE_ACTOR_STATES)('a caller who is %s gets the matrix cell', async (state) => {
    const s = await setup();
    const caller = await workspaceActorIn(s.workspaceId, s.organizationId, state);
    const [status, code, stored] = MATRIX[state];
    const cardId = await newCard(s);
    const before = await stateOf(s, cardId);
    const body = editBody(0, { priority: 'HIGH' });
    const response = await edit(caller.token, cardId, body);
    if (code === 'OK') {
      expectResult(response);
      expect((await cardRow(cardId)).priority).toBe('HIGH');
      return;
    }
    expectError(response, code, status);
    expect(await stateOf(s, cardId)).toEqual(before);
    const receipt = await receiptOf(body.operationId);
    if (stored) {
      expect(receipt).toMatchObject({ status: 'REJECTED', outcomeCode: code });
    } else {
      expect(receipt).toBeUndefined();
    }
  });

  it('refuses the assignee and the reviewer who are not owners, and stores it', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const before = await stateOf(s, cardId);
    for (const caller of [s.assignee, s.reviewer]) {
      const body = editBody(0, { title: 'Mine' });
      expectError(await edit(caller.token, cardId, body), 'FORBIDDEN', 403);
      expect(await receiptOf(body.operationId)).toMatchObject({ outcomeCode: 'FORBIDDEN' });
    }
    expect(await stateOf(s, cardId)).toEqual(before);
  });
});

describe('the board, the workspace, the operation ID and the route', () => {
  const archive = (s: Setup) =>
    fixtureClient().query(
      `UPDATE boards SET status = 'ARCHIVED', archived_at = now(), archived_by_user_id = $2
        WHERE id = $1`,
      [s.boardId, s.owner.userId],
    );

  it('refuses an archived board with BOARD_ARCHIVED and stores it', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await archive(s);
    const before = await stateOf(s, cardId);
    const body = editBody(0, { title: 'Archived' });
    expectError(await edit(s.owner.token, cardId, body), 'BOARD_ARCHIVED', 409);
    expect(await receiptOf(body.operationId)).toMatchObject({ outcomeCode: 'BOARD_ARCHIVED' });
    expect(await stateOf(s, cardId)).toEqual(before);
    // The authority before the board, the board before the version.
    expectError(
      await edit(s.assignee.token, cardId, editBody(0, { title: 'Member' })),
      'FORBIDDEN',
      403,
    );
    expectError(
      await edit(s.owner.token, cardId, editBody(7, { title: 'Stale' })),
      'BOARD_ARCHIVED',
      409,
    );
  });

  it('refuses a card of a pending workspace with WORKSPACE_NOT_ACTIVE, before the board', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await archive(s);
    await fixtureClient().query(
      `UPDATE workspaces SET status = 'PENDING_ACTIVATION', activated_at = NULL WHERE id = $1`,
      [s.workspaceId],
    );
    const body = editBody(0, { title: 'Pending' });
    expectError(await edit(s.owner.token, cardId, body), 'WORKSPACE_NOT_ACTIVE', 409);
    expect(await receiptOf(body.operationId)).toMatchObject({
      outcomeCode: 'WORKSPACE_NOT_ACTIVE',
    });
  });

  // D8: a duplicate meets the current read rule before the stored outcome, so a caller who lost
  // access never gets it back.
  it.each([
    ['deactivated', 'FORBIDDEN', 403],
    ['ended', 'NOT_FOUND', 404],
  ] as const)(
    'answers a duplicate from an owner whose episode is %s with %s, not the stored outcome',
    async (state, code, status) => {
      const s = await setup();
      const cardId = await newCard(s);
      const other = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace owner');
      const body = editBody(0, { title: 'Sent once' });
      expectResult(await edit(other.token, cardId, body));
      const receipt = await receiptOf(body.operationId);
      const after = await stateOf(s, cardId);
      await fixtureClient().query(
        state === 'deactivated'
          ? `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now()
              WHERE id = $1`
          : `UPDATE workspace_memberships SET status = 'ENDED', end_reason = 'REMOVED',
                    ended_at = now() WHERE id = $1`,
        [other.workspaceEpisodeId],
      );
      expectError(await edit(other.token, cardId, body), code, status);
      expect(await receiptOf(body.operationId)).toEqual(receipt);
      expect(await stateOf(s, cardId)).toEqual(after);
    },
  );

  it('answers a duplicate with the stored outcome and records nothing more', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const body = editBody(0, { title: 'Once' });
    const first = expectResult(await edit(s.owner.token, cardId, body));
    const after = await stateOf(s, cardId);
    expect(expectResult(await edit(s.owner.token, cardId, body))).toEqual(first);
    expect(await stateOf(s, cardId)).toEqual(after);
    expectError(
      await edit(s.owner.token, cardId, { ...body, title: 'Twice' }),
      'OPERATION_ID_REUSED',
      409,
    );
  });

  it('answers an unknown card with 404, no session with 401, an unverified account with 403, and stores nothing', async () => {
    const s = await setup();
    const body = editBody(0, { title: 'Nobody' });
    expectError(await edit(s.owner.token, uuidv7(), body), 'NOT_FOUND', 404);
    const cardId = await newCard(s);
    expectError(await api().patch(`/cards/${cardId}`).send(body), 'UNAUTHENTICATED', 401);
    const unverified = await account();
    expectError(await edit(unverified.token, cardId, body), 'EMAIL_NOT_VERIFIED', 403);
    expect(await receiptOf(body.operationId)).toBeUndefined();
  });

  it.each([
    ['a title edit', { title: 'Locked path' }, 1],
    ['a description-only edit, which holds the board row all the same', { description: 'x' }, 0],
  ])('%s follows its row of the path table', async (_, fields, advance) => {
    const s = await setup();
    const cardId = await newCard(s);
    const locks: PathLock[] = [];
    useTransactionHooks({
      beforeLock: ({ label, level, table, mode }) => {
        if (label === 'card.edit-metadata') locks.push({ level, table, mode });
      },
    });
    const before = (await boardRevision(s.boardId)) ?? 0;
    expectResult(await edit(s.owner.token, cardId, editBody(0, fields)));
    expect(locks).toEqual(CARD_PATHS['card.edit-metadata'].locks);
    expect(CARD_PATHS['card.edit-metadata'].advancesBoardRevision).toBe(true);
    expect(await boardRevision(s.boardId)).toBe(before + advance);
  });

  it('counts against card.write: a full limiter answers 429 and stores nothing', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    // The owner spent one request on the card's creation.
    for (let count = 0; count < 599; count += 1) {
      rateLimiter().consume('card.write', s.owner.userId, 600, 3600);
    }
    const body = editBody(0, { title: 'Limited' });
    expectLimited(await edit(s.owner.token, cardId, body), 3600);
    expect(await receiptOf(body.operationId)).toBeUndefined();
  });
});

it('logs IDs and codes only, and stores no field value in a receipt or a job', async () => {
  const s = await setup();
  const cardId = await newCard(s);
  const title = recordSecret(`Title ${uuidv7()}`);
  const description = recordSecret(`Description ${uuidv7()}`);
  const mark = logMark();
  const applied = editBody(0, { title, description });
  expectResult(await edit(s.owner.token, cardId, applied));
  const refused = editBody(1, { title, description });
  expectError(await edit(s.owner.token, cardId, refused), 'CARD_UNCHANGED', 409);
  expect(logged('card.command', mark)).toMatchObject([
    {
      level: INFO,
      command: 'card.edit-metadata',
      status: 'APPLIED',
      code: 'OK',
      cardId,
      operationId: applied.operationId,
      userId: s.owner.userId,
    },
    { level: WARN, status: 'REJECTED', code: 'CARD_UNCHANGED', cardId },
  ]);
  const [texts] = await testDb().prisma.$queryRaw<{ found: number }[]>`
    SELECT count(*)::integer AS found FROM jobs j, operation_receipts r
     WHERE j.payload::text LIKE ${`%${title}%`} OR r.result_ref::text LIKE ${`%${title}%`}
        OR j.payload::text LIKE ${`%${description}%`}
        OR r.result_ref::text LIKE ${`%${description}%`}`;
  expect(texts?.found).toBe(0);
  expectNoSecretLogged();
});
