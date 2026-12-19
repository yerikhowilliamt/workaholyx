// Imported through the package entry, so the test also proves every name is exported.
import {
  createWorkspaceRequestSchema,
  deletionRecordSchema,
  statusLabelsSchema,
  TEXT_LIMITS,
  timezoneSchema,
  updateStatusLabelsRequestSchema,
  updateWorkspaceRequestSchema,
  workspaceDetailSchema,
  workspaceSchema,
} from '../index.js';

const GRINNING_FACE = '\u{1F600}'; // one code point, two UTF-16 code units
const ID = '0190a5f2-7c3b-7d4e-8f00-000000000001';
const TIME = '2026-12-03T06:00:00.000Z';

describe('timezoneSchema', () => {
  it.each([
    ['UTC', 'UTC'],
    ['utc', 'UTC'],
    ['Asia/Jakarta', 'Asia/Jakarta'],
    ['US/Pacific', 'America/Los_Angeles'],
  ])('accepts %p as %p', (zone, canonical) => {
    expect(timezoneSchema.parse(zone)).toBe(canonical);
  });

  it.each([['Bogus/Zone'], [''], ['+07:00'], ['-05:00'], [' Asia/Jakarta'], [7], [null]])(
    'rejects %p',
    (zone) => {
      expect(timezoneSchema.safeParse(zone).success).toBe(false);
    },
  );
});

describe('createWorkspaceRequestSchema', () => {
  it('trims the name and the description and canonicalizes the timezone', () => {
    expect(
      createWorkspaceRequestSchema.parse({
        name: '  Design  ',
        description: '  Builds  ',
        timezone: 'US/Pacific',
      }),
    ).toEqual({ name: 'Design', description: 'Builds', timezone: 'America/Los_Angeles' });
  });

  it('leaves absent fields absent and turns a blank description into null', () => {
    expect(createWorkspaceRequestSchema.parse({ name: 'Design' })).toEqual({ name: 'Design' });
    expect(createWorkspaceRequestSchema.parse({ name: 'Design', description: ' \n ' })).toEqual({
      name: 'Design',
      description: null,
    });
  });

  it('counts the name and the description in code points, after trimming', () => {
    const name = GRINNING_FACE.repeat(TEXT_LIMITS.workspaceName);
    expect(createWorkspaceRequestSchema.parse({ name: ` ${name} ` }).name).toBe(name);
    expect(createWorkspaceRequestSchema.safeParse({ name: `${name}x` }).success).toBe(false);
    const description = GRINNING_FACE.repeat(TEXT_LIMITS.workspaceDescription);
    expect(createWorkspaceRequestSchema.parse({ name: 'D', description }).description).toBe(
      description,
    );
    expect(
      createWorkspaceRequestSchema.safeParse({ name: 'D', description: `${description}x` }).success,
    ).toBe(false);
  });

  it.each([[''], ['   '], [undefined], [null], [7]])('rejects the name %p', (name) => {
    expect(createWorkspaceRequestSchema.safeParse({ name }).success).toBe(false);
  });

  it('rejects an unknown timezone, null as a description and every unknown key', () => {
    for (const body of [
      { name: 'D', timezone: 'Bogus/Zone' },
      { name: 'D', timezone: '' },
      { name: 'D', description: null },
      { name: 'D', reviewRequired: false },
      { name: 'D', organizationId: ID },
    ]) {
      expect(createWorkspaceRequestSchema.safeParse(body).success).toBe(false);
    }
  });
});

describe('updateWorkspaceRequestSchema', () => {
  it('takes any one field, trims the text and canonicalizes the timezone', () => {
    expect(updateWorkspaceRequestSchema.parse({ name: '  Design  ' })).toEqual({ name: 'Design' });
    expect(updateWorkspaceRequestSchema.parse({ timezone: 'US/Pacific' })).toEqual({
      timezone: 'America/Los_Angeles',
    });
    expect(updateWorkspaceRequestSchema.parse({ reviewRequired: true })).toEqual({
      reviewRequired: true,
    });
    expect(updateWorkspaceRequestSchema.parse({ reviewRequired: false })).toEqual({
      reviewRequired: false,
    });
  });

  it('clears the description with null or blank text', () => {
    expect(updateWorkspaceRequestSchema.parse({ description: null })).toEqual({
      description: null,
    });
    expect(updateWorkspaceRequestSchema.parse({ description: ' \n ' })).toEqual({
      description: null,
    });
  });

  it('counts the name in code points, after trimming', () => {
    const name = GRINNING_FACE.repeat(TEXT_LIMITS.workspaceName);
    expect(updateWorkspaceRequestSchema.parse({ name: ` ${name} ` }).name).toBe(name);
    expect(updateWorkspaceRequestSchema.safeParse({ name: `${name}x` }).success).toBe(false);
  });

  it('rejects an empty body, a blank name, a policy that is not a boolean and every unknown key', () => {
    for (const body of [
      {},
      { name: undefined },
      { name: ' ' },
      { name: null },
      { timezone: 'Bogus/Zone' },
      { timezone: null },
      { reviewRequired: 'true' },
      { reviewRequired: null },
      { organizationId: ID },
      { name: 'D', status: 'ACTIVE' },
    ]) {
      expect(updateWorkspaceRequestSchema.safeParse(body).success).toBe(false);
    }
  });
});

describe('updateStatusLabelsRequestSchema', () => {
  it('takes one or more statuses and trims each label', () => {
    expect(
      updateStatusLabelsRequestSchema.parse({ labels: { IN_REVIEW: '  QA  ', DONE: 'Shipped' } }),
    ).toEqual({ labels: { IN_REVIEW: 'QA', DONE: 'Shipped' } });
  });

  it('counts a label in code points, after trimming', () => {
    const label = GRINNING_FACE.repeat(TEXT_LIMITS.statusDisplayLabel);
    expect(updateStatusLabelsRequestSchema.parse({ labels: { TO_DO: ` ${label} ` } })).toEqual({
      labels: { TO_DO: label },
    });
    const tooLong = updateStatusLabelsRequestSchema.safeParse({ labels: { TO_DO: `${label}x` } });
    expect(tooLong.error?.issues.map((issue) => issue.path)).toEqual([['labels', 'TO_DO']]);
  });

  it('rejects no label, a blank label, an unknown status and an unknown key', () => {
    for (const body of [
      {},
      { labels: {} },
      { labels: { TO_DO: undefined } },
      { labels: { TO_DO: ' ' } },
      { labels: { TO_DO: null } },
      { labels: { BACKLOG: 'Backlog' } },
      { labels: { TO_DO: 'Backlog' }, workspaceId: ID },
      { labels: [['TO_DO', 'Backlog']] },
    ]) {
      expect(updateStatusLabelsRequestSchema.safeParse(body).success).toBe(false);
    }
  });
});

const LABELS = {
  TO_DO: 'To Do',
  IN_PROGRESS: 'In Progress',
  AWAITING_REVIEW: 'Awaiting Review',
  IN_REVIEW: 'In Review',
  DONE: 'Done',
  CANCELLED: 'Cancelled',
};

const WORKSPACE = {
  id: ID,
  organizationId: ID,
  name: 'Design',
  description: null,
  status: 'PENDING_ACTIVATION',
  activatedAt: null,
  reviewRequired: false,
  reviewPolicyLocked: false,
  timezone: 'UTC',
  membership: null,
};

describe('workspace models', () => {
  it('accept a list item, with or without the caller membership, and a detail with labels', () => {
    expect(workspaceSchema.parse(WORKSPACE)).toEqual(WORKSPACE);
    const member = {
      ...WORKSPACE,
      status: 'ACTIVE',
      activatedAt: TIME,
      membership: { role: 'MEMBER', status: 'DEACTIVATED', reviewerEligible: false },
    };
    expect(workspaceSchema.parse(member)).toEqual(member);
    expect(workspaceDetailSchema.parse({ ...WORKSPACE, labels: LABELS })).toEqual({
      ...WORKSPACE,
      labels: LABELS,
    });
  });

  it('reject an unknown field, also inside the membership and the labels', () => {
    expect(workspaceSchema.safeParse({ ...WORKSPACE, firstCardCreatedAt: null }).success).toBe(
      false,
    );
    expect(workspaceSchema.safeParse({ ...WORKSPACE, labels: LABELS }).success).toBe(false);
    expect(
      workspaceSchema.safeParse({
        ...WORKSPACE,
        membership: { role: 'OWNER', status: 'ACTIVE', reviewerEligible: true, id: ID },
      }).success,
    ).toBe(false);
    expect(statusLabelsSchema.safeParse({ ...LABELS, BLOCKED: 'Blocked' }).success).toBe(false);
  });

  it('require all six labels and an ended membership never passes', () => {
    const five: Partial<typeof LABELS> = { ...LABELS };
    delete five.CANCELLED;
    expect(statusLabelsSchema.safeParse(five).success).toBe(false);
    expect(
      workspaceSchema.safeParse({
        ...WORKSPACE,
        membership: { role: 'OWNER', status: 'ENDED', reviewerEligible: false },
      }).success,
    ).toBe(false);
  });
});

describe('deletionRecordSchema', () => {
  const RECORD = { cardId: ID, deletedBy: { userId: ID, name: 'A. Owner' }, deletedAt: TIME };

  it('accepts a record of IDs and times', () => {
    expect(deletionRecordSchema.parse(RECORD)).toEqual(RECORD);
  });

  it('rejects any other field, also inside deletedBy, so no card content can pass', () => {
    expect(deletionRecordSchema.safeParse({ ...RECORD, title: 'Card' }).success).toBe(false);
    expect(
      deletionRecordSchema.safeParse({ ...RECORD, deletedBy: { ...RECORD.deletedBy, id: ID } })
        .success,
    ).toBe(false);
    expect(deletionRecordSchema.safeParse({ ...RECORD, deletedAt: '2026-12-03' }).success).toBe(
      false,
    );
  });
});
