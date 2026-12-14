import {
  claimCaseRequestSchema,
  MAX_DISPUTE_EVIDENCE,
  manualDisputeRequestSchema,
  previewCaseRequestSchema,
  resolveCaseRequestSchema,
  TEXT_LIMITS,
  transferCaseRequestSchema,
} from '../index.js';

const GRINNING_FACE = '\u{1F600}'; // one code point, two UTF-16 code units
const id = (n: number) => `0190a5f2-7c3b-7d4e-8f00-${String(n).padStart(12, '0')}`;

const valid = {
  operationId: id(1),
  targetChangeId: id(2),
  reason: 'The approval was given before the last file was reviewed.',
  expectedOutcome: 'Return the card to the reviewer.',
  evidence: [{ commentVersionId: id(3) }, { attachmentId: id(4) }, { cardChangeId: id(5) }],
};

describe('the manual dispute body (FR-36, System Design §4.5, §6.2)', () => {
  it('accepts the three kinds of evidence and trims the texts', () => {
    expect(
      manualDisputeRequestSchema.parse({ ...valid, reason: ' because \n', expectedOutcome: ' x ' }),
    ).toEqual({ ...valid, reason: 'because', expectedOutcome: 'x' });
  });

  it('treats evidence as optional and defaults it to none', () => {
    expect(manualDisputeRequestSchema.parse({ ...valid, evidence: undefined }).evidence).toEqual(
      [],
    );
  });

  it.each(['reason', 'expectedOutcome'] as const)('%s must not be blank', (field) => {
    expect(manualDisputeRequestSchema.safeParse({ ...valid, [field]: ' \n\u0085 ' }).success).toBe(
      false,
    );
    expect(manualDisputeRequestSchema.safeParse({ ...valid, [field]: undefined }).success).toBe(
      false,
    );
  });

  it.each([
    ['reason', TEXT_LIMITS.disputeReason],
    ['expectedOutcome', TEXT_LIMITS.expectedOutcome],
  ] as const)('%s counts at most 5,000 code points, after trimming', (field, limit) => {
    const text = GRINNING_FACE.repeat(limit);
    expect(limit).toBe(5_000);
    expect(manualDisputeRequestSchema.parse({ ...valid, [field]: ` ${text} ` })[field]).toBe(text);
    const result = manualDisputeRequestSchema.safeParse({ ...valid, [field]: `${text}x` });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual([field]);
  });

  it('refuses an unknown field and a target that is not a UUID', () => {
    expect(manualDisputeRequestSchema.safeParse({ ...valid, cardId: id(9) }).success).toBe(false);
    expect(manualDisputeRequestSchema.safeParse({ ...valid, targetChangeId: 'x' }).success).toBe(
      false,
    );
  });

  it.each([
    ['two keys', { commentVersionId: id(3), attachmentId: id(4) }],
    ['no key', {}],
    ['an unknown key', { commentId: id(3) }],
    ['a value that is not a UUID', { attachmentId: 'file' }],
  ])('refuses an evidence item with %s', (_, item) => {
    const result = manualDisputeRequestSchema.safeParse({ ...valid, evidence: [item] });
    expect(result.success).toBe(false);
  });

  it('allows at most 10 items', () => {
    const items = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ cardChangeId: id(100 + index) }));
    expect(MAX_DISPUTE_EVIDENCE).toBe(10);
    expect(manualDisputeRequestSchema.safeParse({ ...valid, evidence: items(10) }).success).toBe(
      true,
    );
    expect(manualDisputeRequestSchema.safeParse({ ...valid, evidence: items(11) }).success).toBe(
      false,
    );
  });

  it('refuses a repeated item at the index of the repeat', () => {
    const result = manualDisputeRequestSchema.safeParse({
      ...valid,
      evidence: [{ attachmentId: id(4) }, { cardChangeId: id(5) }, { attachmentId: id(4) }],
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path)).toEqual([['evidence', 2]]);
  });

  it('does not treat the same ID under two kinds as a repeat', () => {
    expect(
      manualDisputeRequestSchema.safeParse({
        ...valid,
        evidence: [{ attachmentId: id(4) }, { cardChangeId: id(4) }],
      }).success,
    ).toBe(true);
  });

  it('reads an ID written in capitals as the lowercase item, and finds it as a repeat', () => {
    const upper = id(5).toUpperCase();
    const parsed = manualDisputeRequestSchema.safeParse({
      ...valid,
      evidence: [{ attachmentId: upper }],
    });
    expect(parsed.success && parsed.data.evidence).toEqual([{ attachmentId: id(5) }]);
    const repeated = manualDisputeRequestSchema.safeParse({
      ...valid,
      evidence: [{ attachmentId: id(5) }, { attachmentId: upper }],
    });
    expect(repeated.success).toBe(false);
  });
});

describe('the claim and the transfer bodies (FR-37)', () => {
  it('takes an operation ID alone to claim, and refuses any other field', () => {
    expect(claimCaseRequestSchema.safeParse({ operationId: id(1) }).success).toBe(true);
    expect(claimCaseRequestSchema.safeParse({ operationId: id(1), toUserId: id(2) }).success).toBe(
      false,
    );
    expect(claimCaseRequestSchema.safeParse({}).success).toBe(false);
  });

  it('takes an operation ID and the person to hand the case to', () => {
    expect(transferCaseRequestSchema.parse({ operationId: id(1), toUserId: id(2) })).toEqual({
      operationId: id(1),
      toUserId: id(2),
    });
  });

  it.each([
    { operationId: id(1) },
    { operationId: id(1), toUserId: 'not-an-id' },
    { toUserId: id(2) },
  ])('refuses a transfer without a valid target or operation ID: %j', (body) => {
    expect(transferCaseRequestSchema.safeParse(body).success).toBe(false);
  });

  it('refuses a field the transfer does not know', () => {
    expect(
      transferCaseRequestSchema.safeParse({ operationId: id(1), toUserId: id(2), reason: 'x' })
        .success,
    ).toBe(false);
  });
});

describe('the preview and the confirmation of a decision (FR-30, System Design §4.5)', () => {
  const impact = {
    outcomes: [
      {
        objectionId: id(6),
        outcome: 'PRESERVE_SAVED',
        targetChangeId: id(2),
        resultingChange: null,
        supersedes: [],
      },
    ],
  };
  const resolve = {
    operationId: id(1),
    caseRevision: 3,
    outcomes: [{ objectionId: id(6), outcome: 'PRESERVE_SAVED' }],
    reason: 'The saved result stands.',
    confirmedImpact: impact,
  };

  it('accepts a preview with no outcome, and lowercases the IDs of the outcomes', () => {
    expect(previewCaseRequestSchema.parse({}).outcomes).toEqual([]);
    const upper = id(6).toUpperCase();
    expect(
      previewCaseRequestSchema.parse({
        outcomes: [{ objectionId: upper, outcome: 'GRANT_CORRECTION' }],
      }).outcomes[0]?.objectionId,
    ).toBe(id(6));
  });

  it('refuses an unknown outcome and an unknown field of a preview', () => {
    expect(
      previewCaseRequestSchema.safeParse({ outcomes: [{ objectionId: id(6), outcome: 'DELETE' }] })
        .success,
    ).toBe(false);
    expect(previewCaseRequestSchema.safeParse({ outcomes: [], reason: 'x' }).success).toBe(false);
  });

  it('accepts the confirmation the preview describes and trims the reason', () => {
    expect(resolveCaseRequestSchema.parse({ ...resolve, reason: ' ok \n' }).reason).toBe('ok');
  });

  it.each([
    ['a blank reason', { reason: ' \n\u0085 ' }],
    ['a missing reason', { reason: undefined }],
    ['a negative revision', { caseRevision: -1 }],
    ['a fractional revision', { caseRevision: 1.5 }],
    ['a missing impact', { confirmedImpact: undefined }],
    ['an impact with an unknown field', { confirmedImpact: { ...impact, extra: 1 } }],
    ['a reason of 5,001 code points', { reason: GRINNING_FACE.repeat(5_001) }],
  ])('refuses %s', (_, change) => {
    expect(resolveCaseRequestSchema.safeParse({ ...resolve, ...change }).success).toBe(false);
  });

  it('accepts an impact whose outcome changes the card and names what it supersedes', () => {
    const changing = {
      outcomes: [
        {
          ...impact.outcomes[0],
          outcome: 'GRANT_CORRECTION',
          resultingChange: {
            changeType: 'RESOLUTION_APPLIED',
            effects: [
              { element: 'STATUS', to: 'IN_PROGRESS' },
              { element: 'TITLE', to: null },
            ],
          },
          supersedes: [id(3)],
        },
      ],
    };
    expect(
      resolveCaseRequestSchema.safeParse({ ...resolve, confirmedImpact: changing }).success,
    ).toBe(true);
  });

  it.each([
    ['another change type', { changeType: 'STARTED', effects: [] }],
    [
      'an effect with an unknown field',
      { changeType: 'RESOLUTION_APPLIED', effects: [{ element: 'STATUS', to: null, extra: 1 }] },
    ],
    [
      'an effect without an element',
      { changeType: 'RESOLUTION_APPLIED', effects: [{ element: '', to: null }] },
    ],
  ])('refuses an impact with %s', (_, resultingChange) => {
    const bad = { outcomes: [{ ...impact.outcomes[0], resultingChange }] };
    expect(resolveCaseRequestSchema.safeParse({ ...resolve, confirmedImpact: bad }).success).toBe(
      false,
    );
  });

  it('counts the reason in code points after trimming', () => {
    const text = GRINNING_FACE.repeat(TEXT_LIMITS.decisionReason);
    expect(resolveCaseRequestSchema.parse({ ...resolve, reason: ` ${text} ` }).reason).toBe(text);
  });
});
