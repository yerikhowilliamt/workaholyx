// Imported through the package entry, so the test also proves every name is exported.
import {
  cardCancelRequestSchema,
  cardCommandResultSchema,
  cardDetailSchema,
  cardHistoryItemSchema,
  cardMetadataEditRequestSchema,
  cardMoveRequestSchema,
  cardMoveResultSchema,
  cardReplaceAssignmentRequestSchema,
  cardRevisionRequestSchema,
  cardSubmissionRequestSchema,
  cardRequestDeletionRequestSchema,
  cardTransitionRequestSchema,
  commandEnvelopeSchema,
  createCardRequestSchema,
  disputeRecordedResultSchema,
  HISTORY_PAGE_LIMIT,
  historyPageQuerySchema,
  openCaseSchema,
  pageQuerySchema,
  TEXT_LIMITS,
} from '../index.js';

const GRINNING_FACE = '\u{1F600}'; // one code point, two UTF-16 code units
const OPERATION = '0190a5f2-7c3b-7d4e-8f00-000000000001';
const USER = '0190a5f2-7c3b-7d4e-8f00-000000000002';
const valid = { operationId: OPERATION, title: 'Card', assigneeUserId: USER };

describe('createCardRequestSchema (FR-14, System Design §6.2)', () => {
  it('accepts the required fields alone and leaves the optional ones absent', () => {
    expect(createCardRequestSchema.parse(valid)).toEqual(valid);
  });

  it('accepts every optional field', () => {
    const full = {
      ...valid,
      description: 'Outcome',
      reviewerUserId: USER,
      dueAt: '2026-12-24T17:00:00+07:00',
      priority: 'HIGH',
    };
    expect(createCardRequestSchema.parse(full)).toEqual(full);
  });

  it('refuses an unknown field', () => {
    expect(createCardRequestSchema.safeParse({ ...valid, status: 'DONE' }).success).toBe(false);
  });

  it('trims the title and refuses a blank one', () => {
    expect(createCardRequestSchema.parse({ ...valid, title: '  Card  ' }).title).toBe('Card');
    expect(createCardRequestSchema.safeParse({ ...valid, title: ' \n ' }).success).toBe(false);
  });

  it('turns a blank description into null', () => {
    expect(createCardRequestSchema.parse({ ...valid, description: '  ' }).description).toBeNull();
  });

  it('counts the title and the description in code points, after trimming', () => {
    const title = GRINNING_FACE.repeat(TEXT_LIMITS.cardTitle);
    expect(createCardRequestSchema.parse({ ...valid, title: ` ${title} ` }).title).toBe(title);
    expect(createCardRequestSchema.safeParse({ ...valid, title: `${title}x` }).success).toBe(false);
    const description = GRINNING_FACE.repeat(TEXT_LIMITS.cardDescription);
    expect(createCardRequestSchema.parse({ ...valid, description }).description).toBe(description);
    expect(
      createCardRequestSchema.safeParse({ ...valid, description: `${description}x` }).success,
    ).toBe(false);
  });

  it.each(['2026-12-24T17:00:00Z', '2026-12-24T17:00:00.000+07:00', '2026-12-24T17:00:00-05:30'])(
    'accepts the instant %s, which has an offset',
    (dueAt) => {
      expect(createCardRequestSchema.parse({ ...valid, dueAt }).dueAt).toBe(dueAt);
    },
  );

  it.each([
    '0001-01-01T00:00:00Z',
    '9999-12-31T23:59:59.999Z',
    '2026-12-24T17:00:00+15:59',
    '2026-12-24T17:00:00-15:59',
    '2026-12-24T17:00:00.123+07:00',
  ])('accepts %s, at the edge of what PostgreSQL stores and an answer writes', (dueAt) => {
    expect(createCardRequestSchema.parse({ ...valid, dueAt }).dueAt).toBe(dueAt);
  });

  it.each([
    '0000-01-01T00:00:00Z',
    '2027-03-01T08:30:00+16:00',
    '2027-03-01T08:30:00-23:59',
    '0001-01-01T00:00:00+15:59',
    '9999-12-31T23:59:59-00:01',
    '0000-12-31T23:00:00-01:00',
    '9999-12-31T23:59:59.9999999Z',
    '2026-12-24T17:00:00.1234Z',
    `2026-12-24T17:00:00.${'9'.repeat(124)}Z`,
  ])('refuses %s, an instant PostgreSQL cannot store or an answer cannot write', (dueAt) => {
    const result = createCardRequestSchema.safeParse({ ...valid, dueAt });
    expect(result.error?.issues.map((issue) => issue.path)).toEqual([['dueAt']]);
  });

  it('lower-cases the user IDs, as a path ID is', () => {
    const parsed = createCardRequestSchema.parse({
      ...valid,
      assigneeUserId: USER.toUpperCase(),
      reviewerUserId: USER.toUpperCase(),
    });
    expect([parsed.assigneeUserId, parsed.reviewerUserId]).toEqual([USER, USER]);
  });

  it.each(['2026-12-24T17:00:00', '2026-12-24', '24/12/2026 17:00'])(
    'refuses %s, which is not an instant with an offset',
    (dueAt) => {
      expect(createCardRequestSchema.safeParse({ ...valid, dueAt }).success).toBe(false);
    },
  );

  it.each([
    ['an operation ID that is not a UUIDv7', { operationId: USER.replace('-7d4e-', '-4d4e-') }],
    ['an assignee that is not a UUID', { assigneeUserId: 'someone' }],
    ['a reviewer that is not a UUID', { reviewerUserId: 'someone' }],
    ['an unknown priority', { priority: 'URGENT' }],
    ['a missing assignee', { assigneeUserId: undefined }],
  ])('refuses %s', (_case, change) => {
    expect(createCardRequestSchema.safeParse({ ...valid, ...change }).success).toBe(false);
  });
});

const detail = {
  id: USER,
  boardId: USER,
  workspaceId: USER,
  title: 'Card',
  description: null,
  status: 'TO_DO',
  priority: 'NORMAL',
  dueAt: null,
  assignee: { id: USER, name: 'Assignee' },
  reviewer: null,
  revisionRequested: false,
  columnPosition: 0,
  version: 0,
  contextRef: 'v1.payload.mac',
  firstStartedAt: null,
  effectiveCompletedAt: null,
  createdAt: '2026-12-04T10:00:00.000Z',
  heldRoles: [],
  openCase: null,
  outcome: null,
  deletion: null,
  boardStatus: 'ACTIVE',
  attachments: [
    {
      id: OPERATION,
      filename: 'notes.txt',
      sizeBytes: 12,
      contentType: 'text/plain',
      uploader: { id: USER, name: 'Person' },
      uploadedAt: '2026-12-05T03:00:00.000Z',
    },
  ],
};

describe('transition request bodies (FR-16 to FR-19, System Design §4.8.2)', () => {
  const base = { operationId: OPERATION, expectedVersion: 3, contextRef: 'v1.payload.mac' };
  const TEXTS = [
    ['submission', cardSubmissionRequestSchema, 'workSummary', TEXT_LIMITS.workSummary],
    ['revision', cardRevisionRequestSchema, 'reason', TEXT_LIMITS.revisionReason],
    ['cancellation', cardCancelRequestSchema, 'reason', TEXT_LIMITS.cancellationReason],
  ] as const;

  it('accepts the operation ID and the expected version, and nothing else', () => {
    expect(cardTransitionRequestSchema.parse(base)).toEqual(base);
    expect(cardTransitionRequestSchema.parse({ ...base, expectedVersion: 0 })).toEqual({
      ...base,
      expectedVersion: 0,
    });
    expect(cardTransitionRequestSchema.safeParse({ ...base, workSummary: 'x' }).success).toBe(
      false,
    );
  });

  it('accepts the deletion request with the operation ID, the version and the context, and nothing else', () => {
    expect(cardRequestDeletionRequestSchema.parse(base)).toEqual(base);
    expect(cardRequestDeletionRequestSchema.safeParse({ ...base, reason: 'x' }).success).toBe(
      false,
    );
    const without = { operationId: base.operationId, expectedVersion: base.expectedVersion };
    expect(cardRequestDeletionRequestSchema.safeParse(without).success).toBe(false);
  });

  it.each([undefined, -1, 1.5, '3', null, Number.MAX_SAFE_INTEGER + 1])(
    'refuses the expected version %p',
    (expectedVersion) => {
      expect(cardTransitionRequestSchema.safeParse({ ...base, expectedVersion }).success).toBe(
        false,
      );
    },
  );

  it('refuses a body without an operation ID', () => {
    expect(
      cardTransitionRequestSchema.safeParse({ expectedVersion: 3, contextRef: 'v1.payload.mac' })
        .success,
    ).toBe(false);
  });

  it.each([undefined, '', 'x'.repeat(513), 3, null])('refuses the context %p', (contextRef) => {
    expect(cardTransitionRequestSchema.safeParse({ ...base, contextRef }).success).toBe(false);
    expect(
      cardSubmissionRequestSchema.safeParse({ ...base, workSummary: 'x', contextRef }).success,
    ).toBe(false);
  });

  it.each(TEXTS)('the %s body trims its text and refuses an unknown field', (_, schema, key) => {
    expect(schema.parse({ ...base, [key]: '  Done  ' })).toEqual({ ...base, [key]: 'Done' });
    expect(schema.safeParse({ ...base, [key]: 'Done', status: 'DONE' }).success).toBe(false);
  });

  it.each(TEXTS)(
    'the %s body refuses a missing, empty or whitespace text (AC-09)',
    (_, schema, key) => {
      for (const text of [undefined, '', ' ', ' \n\t ', null]) {
        expect(schema.safeParse({ ...base, [key]: text }).success).toBe(false);
      }
    },
  );

  it.each(TEXTS)('the %s body counts its limit in code points', (_, schema, key, limit) => {
    expect(schema.safeParse({ ...base, [key]: GRINNING_FACE.repeat(limit) }).success).toBe(true);
    expect(schema.safeParse({ ...base, [key]: 'x'.repeat(limit + 1) }).success).toBe(false);
  });
});

describe('cardMetadataEditRequestSchema (FR-15, System Design §6.2)', () => {
  const base = { operationId: OPERATION, expectedVersion: 2, contextRef: 'v1.payload.mac' };

  it.each([
    { title: 'New title' },
    { description: 'New description' },
    { dueAt: '2026-12-24T17:00:00+07:00' },
    { priority: 'HIGH' },
    { title: 'T', description: 'D', dueAt: '2026-12-24T10:00:00Z', priority: 'LOW' },
  ])('accepts %p', (fields) => {
    expect(cardMetadataEditRequestSchema.parse({ ...base, ...fields })).toEqual({
      ...base,
      ...fields,
    });
  });

  it('refuses a body that names no field, and an unknown field', () => {
    expect(cardMetadataEditRequestSchema.safeParse(base).success).toBe(false);
    expect(cardMetadataEditRequestSchema.safeParse({ ...base, status: 'DONE' }).success).toBe(
      false,
    );
    expect(
      cardMetadataEditRequestSchema.safeParse({ ...base, title: 'T', assigneeUserId: USER })
        .success,
    ).toBe(false);
  });

  it('clears the description and the due time with null, and a blank description too', () => {
    expect(
      cardMetadataEditRequestSchema.parse({ ...base, description: null, dueAt: null }),
    ).toEqual({ ...base, description: null, dueAt: null });
    expect(cardMetadataEditRequestSchema.parse({ ...base, description: '  ' })).toEqual({
      ...base,
      description: null,
    });
  });

  it('trims the title and refuses a blank or null one', () => {
    expect(cardMetadataEditRequestSchema.parse({ ...base, title: '  T  ' })).toEqual({
      ...base,
      title: 'T',
    });
    for (const title of ['', ' \u0085 ', null]) {
      expect(cardMetadataEditRequestSchema.safeParse({ ...base, title }).success).toBe(false);
    }
  });

  it('counts the title and the description in code points', () => {
    const edit = (fields: object) =>
      cardMetadataEditRequestSchema.safeParse({ ...base, ...fields });
    expect(edit({ title: GRINNING_FACE.repeat(TEXT_LIMITS.cardTitle) }).success).toBe(true);
    expect(edit({ title: 'x'.repeat(TEXT_LIMITS.cardTitle + 1) }).success).toBe(false);
    expect(edit({ description: 'x'.repeat(TEXT_LIMITS.cardDescription) }).success).toBe(true);
    expect(edit({ description: 'x'.repeat(TEXT_LIMITS.cardDescription + 1) }).success).toBe(false);
  });

  // The bound of card creation applies to the edit as well.
  it.each([
    '2026-12-24T17:00:00',
    '0000-01-01T00:00:00Z',
    '2026-12-24T17:00:00.0001Z',
    '2026-12-24T17:00:00+16:00',
    '0001-01-01T00:00:00+01:00',
    '9999-12-31T23:00:00-01:00',
  ])('refuses the due time %s', (dueAt) => {
    expect(cardMetadataEditRequestSchema.safeParse({ ...base, dueAt }).success).toBe(false);
  });

  it.each(['9999-12-31T23:59:59.999Z', '0001-01-01T00:00:00Z'])(
    'accepts the due time %s',
    (dueAt) => {
      expect(cardMetadataEditRequestSchema.parse({ ...base, dueAt })).toEqual({ ...base, dueAt });
    },
  );

  it.each([
    { priority: 'URGENT' },
    { expectedVersion: -1, title: 'T' },
    { operationId: 'x', title: 'T' },
  ])('refuses %p', (fields) => {
    expect(cardMetadataEditRequestSchema.safeParse({ ...base, ...fields }).success).toBe(false);
  });
});

describe('cardMoveRequestSchema (FR-39, System Design §6.2)', () => {
  const OTHER = '0190a5f2-7c3b-7d4e-8f00-000000000003';
  const move = {
    operationId: OPERATION,
    boardRevision: 4,
    previousCardId: USER,
    nextCardId: OTHER,
  };

  it('accepts two neighbors, one, or none', () => {
    expect(cardMoveRequestSchema.parse(move)).toEqual(move);
    for (const ends of [
      { previousCardId: null },
      { nextCardId: null },
      { previousCardId: null, nextCardId: null },
    ]) {
      expect(cardMoveRequestSchema.parse({ ...move, ...ends })).toEqual({ ...move, ...ends });
    }
  });

  it('lower-cases the neighbor IDs like path IDs', () => {
    expect(
      cardMoveRequestSchema.parse({
        ...move,
        previousCardId: USER.toUpperCase(),
        nextCardId: OTHER.toUpperCase(),
      }),
    ).toEqual(move);
  });

  it.each([
    ['previousCardId', { previousCardId: undefined }],
    ['nextCardId', { nextCardId: undefined }],
    ['boardRevision', { boardRevision: undefined }],
    ['boardRevision', { boardRevision: -1 }],
    ['boardRevision', { boardRevision: 1.5 }],
    ['boardRevision', { boardRevision: '4' }],
    ['previousCardId', { previousCardId: 'x' }],
    ['nextCardId', { nextCardId: 'x' }],
    ['operationId', { operationId: 'x' }],
    ['expectedVersion', { expectedVersion: 0 }],
  ])('refuses on %s: %p', (path, fields) => {
    const result = cardMoveRequestSchema.safeParse({ ...move, ...fields });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path[0] ?? '')).toEqual(
      path === 'expectedVersion' ? [''] : [path],
    );
  });
});

describe('card response models', () => {
  it('the command result accepts only its listed fields', () => {
    expect(cardCommandResultSchema.safeParse({ cardId: USER, version: 0 }).success).toBe(true);
    expect(cardCommandResultSchema.safeParse({ cardId: USER, version: 0, x: 1 }).success).toBe(
      false,
    );
  });

  it('the recorded result holds the card, its version, the case and the objection', () => {
    const recorded = { cardId: USER, version: 3, caseId: OPERATION, objectionId: OPERATION };
    expect(disputeRecordedResultSchema.safeParse(recorded).success).toBe(true);
    expect(disputeRecordedResultSchema.safeParse({ ...recorded, x: 1 }).success).toBe(false);
    expect(disputeRecordedResultSchema.safeParse({ cardId: USER, version: 3 }).success).toBe(false);
  });

  it('an open case names its case and its origin, and nothing else', () => {
    expect(openCaseSchema.safeParse({ caseId: OPERATION, origin: 'MANUAL' }).success).toBe(true);
    expect(
      openCaseSchema.safeParse({ caseId: OPERATION, origin: 'AUTOMATIC_CONFLICT' }).success,
    ).toBe(true);
    expect(openCaseSchema.safeParse({ caseId: OPERATION, origin: 'OTHER' }).success).toBe(false);
    expect(openCaseSchema.safeParse({ caseId: OPERATION, origin: 'MANUAL', x: 1 }).success).toBe(
      false,
    );
  });

  it('a command envelope is a result, a recorded dispute, or an error; code and data go together', () => {
    const envelope = commandEnvelopeSchema(cardCommandResultSchema, disputeRecordedResultSchema);
    const applied = { data: { cardId: USER, version: 1 }, errors: null, code: 'OK', status: 200 };
    const recorded = {
      data: { cardId: USER, version: 1, caseId: OPERATION, objectionId: OPERATION },
      errors: null,
      code: 'DISPUTE_RECORDED',
      status: 200,
    };
    expect(envelope.safeParse(applied).success).toBe(true);
    expect(envelope.safeParse(recorded).success).toBe(true);
    expect(envelope.safeParse({ ...recorded, code: 'OK' }).success).toBe(false);
    expect(envelope.safeParse({ ...applied, code: 'DISPUTE_RECORDED' }).success).toBe(false);
  });

  it('the move result accepts only its listed fields', () => {
    expect(cardMoveResultSchema.safeParse({ cardId: USER, boardRevision: 0 }).success).toBe(true);
    expect(cardMoveResultSchema.safeParse({ cardId: USER, version: 0 }).success).toBe(false);
  });

  it('the card detail accepts its listed fields and refuses an unknown one', () => {
    expect(cardDetailSchema.safeParse(detail).success).toBe(true);
    expect(cardDetailSchema.safeParse({ ...detail, unknownField: 'x' }).success).toBe(false);
  });

  it('a file of the detail is refused with an unknown format or field', () => {
    const [file] = detail.attachments;
    for (const changed of [{ contentType: 'image/gif' }, { objectKey: 'x' }, { sizeBytes: 0 }]) {
      const malformed = { ...detail, attachments: [{ ...file, ...changed }] };
      expect(cardDetailSchema.safeParse(malformed).success).toBe(false);
    }
  });

  it.each(Object.keys(detail))('the card detail refuses a detail without %s', (field) => {
    const partial = Object.fromEntries(Object.entries(detail).filter(([key]) => key !== field));
    expect(cardDetailSchema.safeParse(partial).success).toBe(false);
  });
});

describe('card history (FR-24)', () => {
  const person = { id: USER, name: 'Person' };
  const item = {
    id: OPERATION,
    sequence: 1,
    changeType: 'ASSIGNMENT_REPLACED',
    actor: person,
    fromStatus: null,
    toStatus: null,
    workSummary: null,
    reason: null,
    fields: [{ field: 'DUE_AT', before: null, after: '2026-12-05T10:00:00+07:00' }],
    assignments: [{ role: 'REVIEWER', previous: person, next: person, reason: 'MEMBER_LEFT' }],
    comment: null,
    attachment: null,
    persistedAt: '2026-12-05T03:00:00.000Z',
    disputeClosesAt: '2026-12-12T03:01:00.000Z',
    finality: 'OPEN',
  };

  it('an item accepts its listed fields and refuses an unknown one, also in a row', () => {
    expect(cardHistoryItemSchema.safeParse(item).success).toBe(true);
    expect(cardHistoryItemSchema.safeParse({ ...item, x: 1 }).success).toBe(false);
    // `finality` is a listed field since B10.6, so an item without it is refused.
    expect(cardHistoryItemSchema.safeParse({ ...item, finality: undefined }).success).toBe(false);
    const field = { ...item.fields[0], x: 1 };
    expect(cardHistoryItemSchema.safeParse({ ...item, fields: [field] }).success).toBe(false);
    const row = { ...item.assignments[0], x: 1 };
    expect(cardHistoryItemSchema.safeParse({ ...item, assignments: [row] }).success).toBe(false);
  });

  it.each(Object.keys(item))('an item without %s is refused', (key) => {
    const partial = Object.fromEntries(Object.entries(item).filter(([name]) => name !== key));
    expect(cardHistoryItemSchema.safeParse(partial).success).toBe(false);
  });

  it('names the comment of a comment change, with a version for an edit and none for a delete', () => {
    for (const comment of [
      { id: USER, versionNo: 2 },
      { id: USER, versionNo: null },
    ]) {
      expect(cardHistoryItemSchema.safeParse({ ...item, comment }).success).toBe(true);
    }
  });

  it('names the file of an attachment change with its state now', () => {
    const attachment = {
      id: USER,
      filename: 'notes.txt',
      sizeBytes: 12,
      contentType: 'text/plain',
      state: 'REMOVED',
    };
    expect(cardHistoryItemSchema.safeParse({ ...item, attachment }).success).toBe(true);
    for (const changed of [
      { state: 'DELETED' },
      { contentType: 'application/zip' },
      { sizeBytes: 0 },
      { key: 'attachments/x' },
    ]) {
      const malformed = { ...item, attachment: { ...attachment, ...changed } };
      expect(cardHistoryItemSchema.safeParse(malformed).success).toBe(false);
    }
  });

  it('refuses an unknown change type, field, role or reason, and a malformed comment', () => {
    for (const changed of [
      { changeType: 'MOVED' },
      { fields: [{ field: 'STATUS', before: null, after: null }] },
      { assignments: [{ ...item.assignments[0], role: 'OWNER' }] },
      { assignments: [{ ...item.assignments[0], reason: 'VACATION' }] },
      { comment: { id: USER, versionNo: 0 } },
      { comment: { id: USER, versionNo: 1, body: 'Text' } },
    ]) {
      expect(cardHistoryItemSchema.safeParse({ ...item, ...changed }).success).toBe(false);
    }
  });

  it('the page query is the strict cursor query of every list', () => {
    expect(pageQuerySchema.safeParse({ limit: '2', cursor: OPERATION }).success).toBe(true);
    expect(pageQuerySchema.safeParse({ order: 'desc' }).success).toBe(false);
    expect(pageQuerySchema.safeParse({ limit: '0' }).success).toBe(false);
    expect(pageQuerySchema.safeParse({ cursor: '7' }).success).toBe(false);
  });

  it('the history query takes 1 to 25 and defaults to 25; every other list keeps 1 to 100', () => {
    expect(historyPageQuerySchema.parse({})).toEqual({ limit: HISTORY_PAGE_LIMIT.default });
    expect(HISTORY_PAGE_LIMIT).toEqual({ default: 25, max: 25 });
    expect(historyPageQuerySchema.safeParse({ limit: '25' }).success).toBe(true);
    expect(historyPageQuerySchema.safeParse({ limit: '1', cursor: OPERATION }).success).toBe(true);
    for (const limit of ['26', '100', '0']) {
      expect(historyPageQuerySchema.safeParse({ limit }).success).toBe(false);
    }
    expect(historyPageQuerySchema.safeParse({ order: 'desc' }).success).toBe(false);
    expect(pageQuerySchema.safeParse({ limit: '100' }).success).toBe(true);
    expect(pageQuerySchema.parse({})).toEqual({ limit: 50 });
  });
});

describe('cardReplaceAssignmentRequestSchema (FR-20)', () => {
  const base = {
    operationId: OPERATION,
    expectedVersion: 1,
    contextRef: 'v1.payload.mac',
    role: 'REVIEWER',
    newUserId: USER,
  };

  it('accepts either role and lower-cases the new user ID', () => {
    expect(cardReplaceAssignmentRequestSchema.parse(base)).toEqual(base);
    expect(
      cardReplaceAssignmentRequestSchema.parse({
        ...base,
        role: 'ASSIGNEE',
        newUserId: USER.toUpperCase(),
      }),
    ).toEqual({ ...base, role: 'ASSIGNEE' });
  });

  it.each([
    ['an unknown role', { role: 'OWNER' }],
    ['a missing role', { role: undefined }],
    ['a new user that is not a UUID', { newUserId: 'someone' }],
    ['a missing new user', { newUserId: undefined }],
    ['a missing expected version', { expectedVersion: undefined }],
    ['a reason, which only the server derives', { reason: 'MEMBER_LEFT' }],
  ])('refuses %s', (_name, fields) => {
    expect(cardReplaceAssignmentRequestSchema.safeParse({ ...base, ...fields }).success).toBe(
      false,
    );
  });
});
