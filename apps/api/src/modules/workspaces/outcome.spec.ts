import { toOutcome } from './board-summary.service';

describe('toOutcome', () => {
  const base = {
    outcomeChangeId: '01a26ea5-39d0-700d-bea7-879506d5055c',
    outcomeFinality: 'OPEN' as const,
    outcomeChangeType: 'APPROVED',
    outcomeClosesAt: new Date('2026-12-20T09:00:00.000Z'),
  };

  it('is null for a card with no outcome change', () => {
    expect(
      toOutcome({
        outcomeChangeId: null,
        outcomeFinality: null,
        outcomeChangeType: null,
        outcomeClosesAt: null,
      }),
    ).toBeNull();
  });

  it('gives the close of the window as `finalAt`', () => {
    expect(toOutcome(base)).toEqual({
      changeId: base.outcomeChangeId,
      finality: 'OPEN',
      finalAt: '2026-12-20T09:00:00.000Z',
    });
  });

  it('has no `finalAt` for a resolution, which has no window (FR-30)', () => {
    expect(
      toOutcome({
        ...base,
        outcomeFinality: 'NOT_APPLICABLE',
        outcomeChangeType: 'RESOLUTION_APPLIED',
        outcomeClosesAt: null,
      }),
    ).toEqual({ changeId: base.outcomeChangeId, finality: 'NOT_APPLICABLE', finalAt: null });
    // Even a close on a resolution row is never shown.
    expect(toOutcome({ ...base, outcomeChangeType: 'RESOLUTION_APPLIED' })?.finalAt).toBeNull();
  });
});
