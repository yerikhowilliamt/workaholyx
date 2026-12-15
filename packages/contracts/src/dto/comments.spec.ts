import {
  commentCommandResultSchema,
  commentDisputeRecordedResultSchema,
  commentItemSchema,
  commentVersionItemSchema,
  createCommentRequestSchema,
  deleteCommentRequestSchema,
  editCommentRequestSchema,
  TEXT_LIMITS,
} from '../index.js';

const GRINNING_FACE = '\u{1F600}'; // one code point, two UTF-16 code units
const OPERATION = '0190a5f2-7c3b-7d4e-8f00-000000000001';
const COMMENT = '0190a5f2-7c3b-7d4e-8f00-000000000002';

describe('the comment bodies (FR-23, System Design §6.2)', () => {
  const create = { operationId: OPERATION, body: 'A comment' };
  const edit = { ...create, expectedVersionNo: 1, contextRef: 'v1.payload.mac' };

  it.each([
    ['create', createCommentRequestSchema, create],
    ['edit', editCommentRequestSchema, edit],
  ] as const)(
    '%s trims the body and refuses a blank one or an unknown field',
    (_, schema, valid) => {
      expect(schema.parse({ ...valid, body: '  A comment \n' })).toEqual(valid);
      expect(schema.safeParse({ ...valid, body: ' \n\u0085 ' }).success).toBe(false);
      expect(schema.safeParse({ ...valid, body: undefined }).success).toBe(false);
      expect(schema.safeParse({ ...valid, cardId: COMMENT }).success).toBe(false);
    },
  );

  it.each([
    ['create', createCommentRequestSchema, create],
    ['edit', editCommentRequestSchema, edit],
  ] as const)('%s counts at most 5,000 code points, after trimming', (_, schema, valid) => {
    const body = GRINNING_FACE.repeat(TEXT_LIMITS.comment);
    expect(TEXT_LIMITS.comment).toBe(5_000);
    expect(schema.parse({ ...valid, body: ` ${body} ` }).body).toBe(body);
    expect(schema.safeParse({ ...valid, body: `${body}x` }).success).toBe(false);
  });

  it('edit and delete need a comment version from 1 on; create takes none', () => {
    const remove = { operationId: OPERATION, expectedVersionNo: 3, contextRef: 'v1.payload.mac' };
    expect(deleteCommentRequestSchema.parse(remove)).toEqual(remove);
    for (const expectedVersionNo of [0, -1, 1.5, '1', undefined]) {
      expect(deleteCommentRequestSchema.safeParse({ ...remove, expectedVersionNo }).success).toBe(
        false,
      );
      expect(editCommentRequestSchema.safeParse({ ...edit, expectedVersionNo }).success).toBe(
        false,
      );
    }
    expect(createCommentRequestSchema.safeParse({ ...create, expectedVersionNo: 1 }).success).toBe(
      false,
    );
    expect(deleteCommentRequestSchema.safeParse({ ...remove, body: 'x' }).success).toBe(false);
  });

  it('every command needs an operation ID', () => {
    expect(createCommentRequestSchema.safeParse({ body: 'x' }).success).toBe(false);
    expect(
      deleteCommentRequestSchema.safeParse({ expectedVersionNo: 1, contextRef: 'v1.payload.mac' })
        .success,
    ).toBe(false);
  });
});

describe('the comment answers', () => {
  const item = {
    id: COMMENT,
    author: { id: OPERATION, name: 'Person' },
    createdAt: '2026-12-06T03:00:00.000Z',
    versionNo: 2,
    contextRef: 'v1.payload.mac',
    edited: true,
    editedAt: '2026-12-06T04:00:00.000Z',
    deletedAt: null,
    body: 'Text',
  };

  it('a comment item takes a deleted comment without its body, and refuses an unknown field', () => {
    expect(commentItemSchema.safeParse(item).success).toBe(true);
    const deleted = { ...item, deletedAt: '2026-12-06T05:00:00.000Z', body: null };
    expect(commentItemSchema.safeParse(deleted).success).toBe(true);
    expect(commentItemSchema.safeParse({ ...item, cardId: COMMENT }).success).toBe(false);
    expect(commentItemSchema.safeParse({ ...item, body: '' }).success).toBe(false);
  });

  it.each(Object.keys(item))('a comment item without %s is refused', (key) => {
    const partial = Object.fromEntries(Object.entries(item).filter(([name]) => name !== key));
    expect(commentItemSchema.safeParse(partial).success).toBe(false);
  });

  it('a version item and a command result hold their fields only', () => {
    const version = { versionNo: 1, body: 'Text', createdAt: '2026-12-06T03:00:00.000Z' };
    expect(commentVersionItemSchema.safeParse(version).success).toBe(true);
    expect(commentVersionItemSchema.safeParse({ ...version, versionNo: 0 }).success).toBe(false);
    const result = { commentId: COMMENT, versionNo: 1 };
    expect(commentCommandResultSchema.safeParse(result).success).toBe(true);
    expect(commentCommandResultSchema.safeParse({ ...result, cardId: COMMENT }).success).toBe(
      false,
    );
  });

  it('the recorded result of a comment names the comment, its version, the case and the objection', () => {
    const recorded = {
      commentId: COMMENT,
      versionNo: 2,
      caseId: OPERATION,
      objectionId: OPERATION,
    };
    expect(commentDisputeRecordedResultSchema.safeParse(recorded).success).toBe(true);
    expect(
      commentDisputeRecordedResultSchema.safeParse({ ...recorded, cardId: COMMENT }).success,
    ).toBe(false);
    expect(
      commentDisputeRecordedResultSchema.safeParse({ commentId: COMMENT, versionNo: 2 }).success,
    ).toBe(false);
  });
});
