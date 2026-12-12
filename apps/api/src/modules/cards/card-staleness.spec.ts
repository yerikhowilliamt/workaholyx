// The write sets of System Design §4.8.2 and the stale rule of steps 2 and 3, without a database.
import type { CardStatus } from '@workaholyx/contracts';
import { ApiException } from '../../common/http/exception.filter';
import {
  assignmentsAtBase,
  attachmentElement,
  COMMAND_WRITE_SETS,
  ConflictFound,
  invalidatingChange,
  isStale,
  type LaterChange,
  settleConflict,
  statusAtBase,
  statusBefore,
  writeSetOf,
} from './card-staleness';

const CHANGE_ID = '01936f0e-6a4b-7c3d-8e9f-0a1b2c3d4e61';
const ACTOR_ID = '01936f0e-6a4b-7c3d-8e9f-0a1b2c3d4e62';

const change = (
  changeType: string,
  fields: string[] = [],
  roles: string[] = [],
  fromStatus: CardStatus | null = null,
  attachmentId: string | null = null,
): LaterChange => ({
  id: CHANGE_ID,
  actorUserId: ACTOR_ID,
  finality: 'OPEN',
  windowOpen: true,
  changeType,
  fromStatus,
  fields,
  fieldValues: [],
  roles,
  replaced: [],
  attachmentId,
});
const FILE_A = '01936f0e-6a4b-7c3d-8e9f-0a1b2c3d4e5f';
const FILE_B = '01936f0e-6a4b-7c3d-8e9f-0a1b2c3d4e60';
const fileChange = (changeType: string, attachmentId: string) =>
  change(changeType, [], [], null, attachmentId);

const EVERY = [
  'STATUS',
  'TITLE',
  'DESCRIPTION',
  'DUE_AT',
  'PRIORITY',
  'ASSIGNEE',
  'REVIEWER',
  'ATTACHMENT',
];

describe('writeSetOf: the elements a recorded change wrote', () => {
  // Every value of the card_change_type enum (ERD §2.3).
  it.each([
    ['STARTED', ['STATUS']],
    ['SUBMITTED', ['STATUS']],
    ['COMPLETED', ['STATUS']],
    ['REVIEW_STARTED', ['STATUS']],
    ['REVISION_REQUESTED', ['STATUS']],
    ['APPROVED', ['STATUS']],
    ['CANCELLED', ['STATUS']],
    ['DELETION_REQUESTED', ['STATUS']],
    ['ATTACHMENT_ADDED', ['ATTACHMENT']],
    ['ATTACHMENT_REMOVED', ['ATTACHMENT']],
    ['COMMENT_EDITED', []],
    ['COMMENT_DELETED', []],
    ['RESOLUTION_APPLIED', EVERY],
    ['CREATED', EVERY],
  ])('%s writes %p', (changeType, elements) => {
    expect(writeSetOf(change(changeType))).toEqual(elements);
  });

  it('a metadata edit writes the fields of its rows only', () => {
    expect(writeSetOf(change('METADATA_EDITED', ['PRIORITY']))).toEqual(['PRIORITY']);
    expect(writeSetOf(change('METADATA_EDITED', ['DUE_AT', 'TITLE']))).toEqual(['TITLE', 'DUE_AT']);
  });

  it('an attachment change writes the file it names only', () => {
    expect(writeSetOf(fileChange('ATTACHMENT_ADDED', FILE_A))).toEqual([`ATTACHMENT:${FILE_A}`]);
    expect(writeSetOf(fileChange('ATTACHMENT_REMOVED', FILE_B))).toEqual([`ATTACHMENT:${FILE_B}`]);
  });

  it('a replacement writes the roles of its rows only', () => {
    expect(writeSetOf(change('ASSIGNMENT_REPLACED', [], ['REVIEWER']))).toEqual(['REVIEWER']);
    expect(writeSetOf(change('ASSIGNMENT_REPLACED', [], ['ASSIGNEE']))).toEqual(['ASSIGNEE']);
  });

  it('a type it does not know counts as writing every element', () => {
    expect(writeSetOf(change('SOMETHING_NEW'))).toEqual(EVERY);
  });
});

describe('COMMAND_WRITE_SETS', () => {
  it('every transition and a cancellation write the status; a submission and a completion also lock the metadata', () => {
    expect(COMMAND_WRITE_SETS).toEqual({
      'card.start': ['STATUS'],
      'card.submit': ['STATUS', 'TITLE', 'DESCRIPTION', 'DUE_AT', 'PRIORITY'],
      'card.complete': ['STATUS', 'TITLE', 'DESCRIPTION', 'DUE_AT', 'PRIORITY'],
      'card.begin-review': ['STATUS'],
      'card.request-revision': ['STATUS'],
      'card.approve': ['STATUS'],
      'card.cancel': ['STATUS'],
    });
  });
});

describe('isStale (steps 2 and 3)', () => {
  const status = COMMAND_WRITE_SETS['card.start'];
  const submit = COMMAND_WRITE_SETS['card.submit'];

  it('step 2: at the current version the command runs', () => {
    expect(isStale(4, 4, [], status)).toBe(false);
  });

  it('an expected version above the card version must refresh', () => {
    expect(isStale(5, 4, [], status)).toBe(true);
  });

  it('step 3: behind, with every later change disjoint, the command runs', () => {
    const later = [
      change('METADATA_EDITED', ['PRIORITY']),
      change('ATTACHMENT_ADDED'),
      change('ASSIGNMENT_REPLACED', [], ['REVIEWER']),
    ];
    expect(isStale(1, 4, later, status)).toBe(false);
  });

  it('behind, with one later change on the same element, the command must refresh', () => {
    expect(isStale(1, 3, [change('METADATA_EDITED', ['TITLE']), change('STARTED')], status)).toBe(
      true,
    );
  });

  it('a file command overlaps a later change of the same file only (System Design §4.8.2)', () => {
    const fileA = [attachmentElement(FILE_A)];
    expect(isStale(1, 2, [fileChange('ATTACHMENT_ADDED', FILE_B)], fileA)).toBe(false);
    expect(isStale(1, 2, [fileChange('ATTACHMENT_REMOVED', FILE_A)], fileA)).toBe(true);
    expect(isStale(1, 2, [change('METADATA_EDITED', ['TITLE']), change('STARTED')], fileA)).toBe(
      false,
    );
  });

  it('a change of unknown type, or an attachment change without its file, overlaps every file', () => {
    const fileA = [attachmentElement(FILE_A)];
    expect(isStale(1, 2, [change('RESOLUTION_APPLIED')], fileA)).toBe(true);
    expect(isStale(1, 2, [change('ATTACHMENT_ADDED')], fileA)).toBe(true);
  });

  it('a submission after a title edit overlaps; after an attachment it does not (System Design §4.8.2)', () => {
    expect(isStale(2, 3, [change('METADATA_EDITED', ['TITLE'])], submit)).toBe(true);
    expect(isStale(2, 3, [change('ATTACHMENT_ADDED')], submit)).toBe(false);
  });
});

describe('statusAtBase: the status a stale command was based on', () => {
  it('is the current status when no later change moved the card', () => {
    expect(statusAtBase('IN_PROGRESS', [])).toBe('IN_PROGRESS');
    expect(statusAtBase('IN_PROGRESS', [change('METADATA_EDITED', ['TITLE'])])).toBe('IN_PROGRESS');
  });

  it('is the status the first later move left, not a later one', () => {
    const later = [
      change('METADATA_EDITED', ['PRIORITY']),
      change('SUBMITTED', [], [], 'IN_PROGRESS'),
      change('REVIEW_STARTED', [], [], 'AWAITING_REVIEW'),
    ];
    expect(statusAtBase('IN_REVIEW', later)).toBe('IN_PROGRESS');
  });
});

describe('an edit is stale on the fields it names only (System Design §4.8.2)', () => {
  it('a title edit runs after a priority edit and refreshes after a title edit', () => {
    expect(isStale(1, 2, [change('METADATA_EDITED', ['PRIORITY'])], ['TITLE'])).toBe(false);
    expect(isStale(1, 2, [change('METADATA_EDITED', ['TITLE'])], ['TITLE'])).toBe(true);
  });

  it('a status change does not overlap an edit; the field lock decides it', () => {
    expect(isStale(1, 2, [change('SUBMITTED', [], [], 'IN_PROGRESS')], ['TITLE'])).toBe(false);
  });
});

describe('a replacement is stale on the role it names only (FR-20, System Design §4.8.2)', () => {
  it('a reviewer replacement runs after an assignee replacement, a move or an edit', () => {
    const later = [
      change('ASSIGNMENT_REPLACED', [], ['ASSIGNEE']),
      change('STARTED', [], [], 'TO_DO'),
      change('METADATA_EDITED', ['TITLE']),
    ];
    expect(isStale(0, 3, later, ['REVIEWER'])).toBe(false);
  });

  it('refreshes after a replacement of the same role', () => {
    expect(isStale(0, 1, [change('ASSIGNMENT_REPLACED', [], ['REVIEWER'])], ['REVIEWER'])).toBe(
      true,
    );
  });
});

describe('assignmentsAtBase: the assignments a stale replacement was based on (FR-20)', () => {
  const current = { assigneeUserId: 'a2', reviewerUserId: 'r3', status: 'TO_DO' as const };
  const replaced = (role: 'ASSIGNEE' | 'REVIEWER', previousUserId: string): LaterChange => ({
    ...change('ASSIGNMENT_REPLACED', [], [role]),
    replaced: [{ role, previousUserId }],
  });

  it('is the current assignment when no later change replaced it', () => {
    expect(assignmentsAtBase(current, [change('STARTED', [], [], 'TO_DO')])).toEqual(current);
  });

  it('is the holder the first later replacement of each role replaced, not a later one', () => {
    const later = [
      replaced('REVIEWER', 'r1'),
      change('METADATA_EDITED', ['TITLE']),
      replaced('ASSIGNEE', 'a1'),
      replaced('REVIEWER', 'r2'),
    ];
    expect(assignmentsAtBase(current, later)).toEqual({
      assigneeUserId: 'a1',
      reviewerUserId: 'r1',
      status: 'TO_DO',
    });
  });
});

// Steps 4 and 5 of System Design §4.8.2 over the changes a command conflicts with.
describe('settleConflict: the target of step 4 and the answer of step 5', () => {
  const AT = '2026-12-12 10:00:00.123456+00';
  const withState = (
    id: string,
    finality: string,
    windowOpen = true,
    changeType = 'APPROVED',
  ): LaterChange => ({ ...change(changeType), id, finality, windowOpen });
  const outcome = (candidates: LaterChange[]): unknown => {
    try {
      return settleConflict(candidates, AT);
    } catch (error: unknown) {
      return error;
    }
  };

  it('targets the earliest change that can still be disputed, and keeps the time', () => {
    const found = outcome([
      withState('settled', 'FINAL', false),
      withState('first', 'OPEN'),
      withState('second', 'UNDER_CASE'),
    ]);
    expect(found).toBeInstanceOf(ConflictFound);
    expect((found as ConflictFound).target.id).toBe('first');
    expect((found as ConflictFound).registeredAt).toBe(AT);
  });

  it.each(['FINAL', 'RESOLVED', 'SUPERSEDED'])(
    'a %s change is settled: STALE_FINAL',
    (finality) => {
      expect(outcome([withState('s', finality)])).toEqual(new ApiException('STALE_FINAL'));
    },
  );

  it('an open change whose window has closed is settled: STALE_FINAL', () => {
    expect(outcome([withState('s', 'OPEN', false)])).toEqual(new ApiException('STALE_FINAL'));
  });

  it('a resolution cannot be disputed: STALE_REFRESH', () => {
    expect(outcome([withState('s', 'NOT_APPLICABLE', true, 'RESOLUTION_APPLIED')])).toEqual(
      new ApiException('STALE_REFRESH'),
    );
  });

  it('with none disputable the earliest candidate decides the answer', () => {
    const settled = withState('a', 'FINAL', false);
    const resolution = withState('b', 'NOT_APPLICABLE', true, 'RESOLUTION_APPLIED');
    expect(outcome([settled, resolution])).toEqual(new ApiException('STALE_FINAL'));
    expect(outcome([resolution, settled])).toEqual(new ApiException('STALE_REFRESH'));
  });
});

describe('invalidatingChange: the change a command valid at its base is invalid now because of', () => {
  const moved = (id: string, from: CardStatus) => ({
    ...change('STARTED', [], [], from),
    id,
  });
  const editable = (status: CardStatus) => status === 'TO_DO' || status === 'IN_PROGRESS';
  const cause = (current: CardStatus, later: LaterChange[]) =>
    invalidatingChange(later, current, statusBefore, editable)?.id;

  it('is the change that locked the fields, not the first status move', () => {
    const later = [moved('start', 'TO_DO'), moved('submit', 'IN_PROGRESS')];
    expect(cause('AWAITING_REVIEW', later)).toBe('submit');
  });

  it('is the last locking step when the card came back and was locked again', () => {
    const later = [
      moved('start', 'TO_DO'),
      moved('submit', 'IN_PROGRESS'),
      moved('begin', 'AWAITING_REVIEW'),
      moved('revise', 'IN_REVIEW'),
      moved('submit again', 'IN_PROGRESS'),
    ];
    expect(cause('AWAITING_REVIEW', later)).toBe('submit again');
  });

  it('is undefined when the command is valid now', () => {
    expect(cause('IN_PROGRESS', [moved('start', 'TO_DO')])).toBeUndefined();
  });

  it('is undefined when the card was locked for a while and is open again', () => {
    const later = [
      moved('submit', 'IN_PROGRESS'),
      moved('begin', 'AWAITING_REVIEW'),
      moved('revise', 'IN_REVIEW'),
    ];
    expect(cause('IN_PROGRESS', later)).toBeUndefined();
  });

  it('is undefined when the command was already invalid at its base', () => {
    expect(cause('IN_REVIEW', [moved('begin', 'AWAITING_REVIEW')])).toBeUndefined();
  });

  it('replays any state, not only the status: a holder replaced twice', () => {
    const replaced = (id: string, role: 'ASSIGNEE' | 'REVIEWER', previousUserId: string) => ({
      ...change('ASSIGNMENT_REPLACED', [], [role]),
      id,
      replaced: [{ role, previousUserId }],
    });
    // The reviewer was `a`, then `b`, now `c`; the command is valid only while the reviewer is `a`.
    const later = [replaced('first', 'REVIEWER', 'a'), replaced('second', 'REVIEWER', 'b')];
    const found = invalidatingChange(
      later,
      'c',
      (after, c) => c.replaced[0]?.previousUserId ?? after,
      (reviewer) => reviewer === 'a',
    );
    expect(found?.id).toBe('first');
  });
});
