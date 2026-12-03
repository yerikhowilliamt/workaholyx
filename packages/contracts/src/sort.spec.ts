// Imported through the package entry, so the test also proves the name is exported.
import { comparePersonalSort, type PersonalSortCard } from './index.js';

const ID_1 = '0190a5f2-7c3b-7d4e-8f00-000000000001';
const ID_2 = '0190a5f2-7c3b-7d4e-8f00-000000000002';
const EARLY = '2026-12-03T06:00:00.000Z';
const LATE = '2026-12-04T06:00:00.000Z';

function card(overrides: Partial<PersonalSortCard>): PersonalSortCard {
  return { id: ID_1, priority: 'NORMAL', dueAt: null, createdAt: EARLY, ...overrides };
}

// System Design §6.2: priority High, Normal, Low; due time ascending with no due time last; then
// card creation time; then card ID. Each row differs from the next key on, so a dropped or
// reversed key changes its answer.
const CASES: [string, PersonalSortCard, PersonalSortCard][] = [
  ['HIGH before NORMAL', card({ priority: 'HIGH' }), card({ priority: 'NORMAL', id: ID_2 })],
  ['NORMAL before LOW', card({ priority: 'NORMAL' }), card({ priority: 'LOW', id: ID_2 })],
  [
    'priority before due time',
    card({ priority: 'HIGH', dueAt: LATE }),
    card({ priority: 'LOW', dueAt: EARLY }),
  ],
  ['the earlier due time first', card({ dueAt: EARLY }), card({ dueAt: LATE })],
  ['a due time before none', card({ dueAt: LATE }), card({ dueAt: null })],
  [
    'priority before a missing due time',
    card({ priority: 'HIGH', dueAt: null }),
    card({ priority: 'LOW', dueAt: EARLY }),
  ],
  [
    'due time before creation time',
    card({ dueAt: EARLY, createdAt: LATE }),
    card({ dueAt: LATE, createdAt: EARLY }),
  ],
  [
    'equal priority and due time: the earlier creation first',
    card({ dueAt: EARLY, createdAt: EARLY, id: ID_2 }),
    card({ dueAt: EARLY, createdAt: LATE, id: ID_1 }),
  ],
  [
    'no due time on both: the earlier creation first',
    card({ createdAt: EARLY, id: ID_2 }),
    card({ createdAt: LATE, id: ID_1 }),
  ],
  ['every other key equal: the lower ID first', card({ id: ID_1 }), card({ id: ID_2 })],
];

describe('comparePersonalSort', () => {
  it.each(CASES)('puts %s', (_name, first, second) => {
    expect(comparePersonalSort(first, second)).toBeLessThan(0);
    expect(comparePersonalSort(second, first)).toBeGreaterThan(0);
  });

  it('answers 0 only for the same card', () => {
    expect(comparePersonalSort(card({}), card({}))).toBe(0);
  });

  it('sorts a column into the personal order without changing the array it was given', () => {
    const cards = [
      card({ id: '0190a5f2-7c3b-7d4e-8f00-00000000000a', priority: 'LOW' }),
      card({ id: '0190a5f2-7c3b-7d4e-8f00-00000000000b', dueAt: null }),
      card({ id: '0190a5f2-7c3b-7d4e-8f00-00000000000c', dueAt: LATE }),
      card({ id: '0190a5f2-7c3b-7d4e-8f00-00000000000d', priority: 'HIGH', dueAt: LATE }),
      card({ id: '0190a5f2-7c3b-7d4e-8f00-00000000000e', dueAt: EARLY }),
    ];
    const shared = cards.map((item) => item.id);
    expect(cards.toSorted(comparePersonalSort).map((item) => item.id.slice(-1))).toEqual([
      'd',
      'e',
      'c',
      'b',
      'a',
    ]);
    expect(cards.map((item) => item.id)).toEqual(shared);
  });
});
