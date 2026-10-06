import {
  LOCK_LEVELS,
  LockOrderError,
  LockOrderTracker,
  sortLockIds,
  type LockLevel,
  type LockMode,
  type LockRequest,
} from './lock-order';

// Fixed IDs in ascending order, so the tests can state the expected order directly.
const ID = [
  '00000000-0000-7000-8000-000000000001',
  '00000000-0000-7000-8000-000000000002',
  '00000000-0000-7000-8000-000000000003',
  '0190f3a2-0000-7000-8000-00000000000a',
  'ffffffff-ffff-7fff-bfff-ffffffffffff',
] as const;

function request(
  level: LockLevel,
  mode: LockMode,
  ids: readonly string[] = [ID[0]],
  table = `${level}s`,
): LockRequest {
  return { level, table, ids, mode };
}

describe('sortLockIds', () => {
  it('sorts ascending and removes duplicates', () => {
    expect(sortLockIds([ID[4], ID[1], ID[3], ID[1], ID[0]])).toEqual([ID[0], ID[1], ID[3], ID[4]]);
  });

  it('sorts by hex value, as PostgreSQL orders uuid', () => {
    const ids = ['a0000000-0000-7000-8000-000000000000', '90000000-0000-7000-8000-000000000000'];
    expect(sortLockIds(ids)).toEqual([ids[1], ids[0]]);
  });

  it.each([
    ['uppercase', '0190F3A2-0000-7000-8000-00000000000A'],
    ['no hyphens', '0190f3a2000070008000000000000000a'],
    ['braces', '{0190f3a2-0000-7000-8000-00000000000a}'],
    ['empty', ''],
    ['SQL', "x' OR '1'='1"],
  ])('rejects an ID that is not a lowercase canonical UUID (%s)', (_case, id) => {
    expect(() => sortLockIds([ID[0], id])).toThrow(LockOrderError);
  });
});

describe('LockOrderTracker', () => {
  describe('going down the hierarchy', () => {
    it('admits the full chain organization → workspace → board → card → entity', () => {
      const tracker = new LockOrderTracker();
      for (const level of LOCK_LEVELS) {
        expect(() => tracker.admit(request(level, 'UPDATE'))).not.toThrow();
      }
    });

    it('admits a chain that starts below the organization or skips levels', () => {
      const tracker = new LockOrderTracker();
      tracker.admit(request('board', 'UPDATE'));
      tracker.admit(request('card', 'UPDATE'));
      tracker.admit(request('entity', 'UPDATE', [ID[0]], 'card_changes'));

      const skipping = new LockOrderTracker();
      skipping.admit(request('organization', 'SHARE'));
      expect(() => skipping.admit(request('card', 'SHARE'))).not.toThrow();
    });

    it('returns the IDs deduplicated and sorted', () => {
      const tracker = new LockOrderTracker();
      const admitted = tracker.admit(request('card', 'UPDATE', [ID[3], ID[0], ID[3], ID[2]]));
      expect(admitted).toEqual({
        level: 'card',
        table: 'cards',
        ids: [ID[0], ID[2], ID[3]],
        mode: 'UPDATE',
      });
    });
  });

  describe('a request that goes back up the hierarchy', () => {
    const upward: [LockLevel, LockLevel][] = [];
    LOCK_LEVELS.forEach((lower, lowerIndex) => {
      LOCK_LEVELS.slice(0, lowerIndex).forEach((higher) => upward.push([lower, higher]));
    });

    it.each(upward)('throws for %s, then %s', (lower, higher) => {
      const tracker = new LockOrderTracker();
      tracker.admit(request(lower, 'SHARE'));
      expect(() => tracker.admit(request(higher, 'SHARE'))).toThrow(LockOrderError);
      expect(() => tracker.admit(request(higher, 'UPDATE'))).toThrow(/Lock order violation/);
    });

    it('throws even when the upward request has no IDs', () => {
      const tracker = new LockOrderTracker();
      tracker.admit(request('card', 'UPDATE'));
      expect(() => tracker.admit(request('board', 'UPDATE', []))).toThrow(LockOrderError);
    });

    it('records nothing for a rejected request', () => {
      const tracker = new LockOrderTracker();
      tracker.admit(request('board', 'SHARE'));
      expect(() => tracker.admit(request('organization', 'UPDATE'))).toThrow(LockOrderError);
      // Had the rejected organization lock been recorded, the board would now be "upward".
      expect(() => tracker.admit(request('board', 'SHARE', [ID[1]]))).not.toThrow();
    });
  });

  describe('a SHARE → UPDATE upgrade at the same level', () => {
    it.each(LOCK_LEVELS)('throws at %s level for the same row', (level) => {
      const tracker = new LockOrderTracker();
      tracker.admit(request(level, 'SHARE', [ID[1]]));
      expect(() => tracker.admit(request(level, 'UPDATE', [ID[1]]))).toThrow(
        /Lock upgrade violation/,
      );
    });

    it('throws for another row of the same level', () => {
      const tracker = new LockOrderTracker();
      tracker.admit(request('board', 'SHARE', [ID[1]]));
      expect(() => tracker.admit(request('board', 'UPDATE', [ID[2]]))).toThrow(LockOrderError);
    });

    it('throws when the SHARE lock was taken on a higher level first', () => {
      const tracker = new LockOrderTracker();
      tracker.admit(request('organization', 'SHARE'));
      tracker.admit(request('workspace', 'SHARE'));
      tracker.admit(request('workspace', 'SHARE', [ID[1]]));
      expect(() => tracker.admit(request('workspace', 'UPDATE', [ID[2]]))).toThrow(LockOrderError);
    });

    it('admits UPDATE then SHARE at the same level (no upgrade)', () => {
      const tracker = new LockOrderTracker();
      tracker.admit(request('card', 'UPDATE', [ID[1]]));
      expect(() => tracker.admit(request('card', 'SHARE', [ID[1], ID[2]]))).not.toThrow();
    });

    it('keeps rows held FOR UPDATE exclusive when they are requested again FOR SHARE', () => {
      const tracker = new LockOrderTracker();
      tracker.admit(request('card', 'UPDATE', [ID[1]]));
      tracker.admit(request('card', 'SHARE', [ID[1]]));
      expect(() => tracker.admit(request('card', 'UPDATE', [ID[2]]))).not.toThrow();
    });

    it('admits SHARE at one level and UPDATE at a lower one', () => {
      const tracker = new LockOrderTracker();
      tracker.admit(request('organization', 'SHARE'));
      tracker.admit(request('workspace', 'SHARE'));
      expect(() => tracker.admit(request('board', 'UPDATE'))).not.toThrow();
    });
  });

  describe('IDs within a level across several requests', () => {
    it('admits a later request whose new IDs are all greater', () => {
      const tracker = new LockOrderTracker();
      tracker.admit(request('card', 'UPDATE', [ID[0], ID[1]]));
      expect(() => tracker.admit(request('card', 'UPDATE', [ID[2], ID[4]]))).not.toThrow();
    });

    it('throws when a later request adds an ID below one already locked', () => {
      const tracker = new LockOrderTracker();
      tracker.admit(request('card', 'UPDATE', [ID[2]]));
      expect(() => tracker.admit(request('card', 'UPDATE', [ID[1]]))).toThrow(/ascending order/);
      expect(() => tracker.admit(request('card', 'UPDATE', [ID[2], ID[1], ID[4]]))).toThrow(
        LockOrderError,
      );
    });

    it('admits IDs already held, alone or with greater new ones', () => {
      const tracker = new LockOrderTracker();
      tracker.admit(request('card', 'UPDATE', [ID[1], ID[3]]));
      expect(() => tracker.admit(request('card', 'UPDATE', [ID[1]]))).not.toThrow();
      expect(() => tracker.admit(request('card', 'UPDATE', [ID[1], ID[3], ID[4]]))).not.toThrow();
    });

    it('orders IDs per table, so two entity tables do not constrain each other', () => {
      const tracker = new LockOrderTracker();
      tracker.admit(request('entity', 'UPDATE', [ID[4]], 'comments'));
      expect(() =>
        tracker.admit(request('entity', 'UPDATE', [ID[0]], 'disputes_cases')),
      ).not.toThrow();
    });
  });

  describe('an empty request', () => {
    it('records nothing', () => {
      const tracker = new LockOrderTracker();
      expect(tracker.admit(request('card', 'SHARE', [])).ids).toEqual([]);
      // Neither the card level nor its SHARE mode was recorded.
      expect(() => tracker.admit(request('organization', 'UPDATE'))).not.toThrow();
      expect(() => tracker.admit(request('card', 'UPDATE'))).not.toThrow();
    });
  });

  describe('invalid requests', () => {
    it.each([
      ['an unknown level', { ...request('card', 'UPDATE'), level: 'team' as LockLevel }],
      ['an unknown mode', { ...request('card', 'UPDATE'), mode: 'NO KEY UPDATE' as LockMode }],
      ['a quoted table', request('card', 'UPDATE', [ID[0]], 'cards"; DROP TABLE x; --')],
      ['a schema-qualified table', request('card', 'UPDATE', [ID[0]], 'public.cards')],
      ['an uppercase table', request('card', 'UPDATE', [ID[0]], 'Cards')],
      ['an empty table', request('card', 'UPDATE', [ID[0]], '')],
      ['a table over 63 characters', request('card', 'UPDATE', [ID[0]], 'a'.repeat(64))],
      ['an invalid ID', request('card', 'UPDATE', ['not-a-uuid'])],
    ])('throws for %s', (_case, invalid) => {
      expect(() => new LockOrderTracker().admit(invalid)).toThrow(LockOrderError);
    });
  });
});
