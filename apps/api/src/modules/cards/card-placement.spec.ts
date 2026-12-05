// The neighbor rule of a shared reorder (System Design §4.6, §6.2), without a database: the e2e
// spec of the move proves the same rule through the route.
import { resolveMove } from './card-placement';

const COLUMN = ['a', 'b', 'c', 'd', 'e'];

describe('resolveMove', () => {
  it.each([
    ['to the top', 'd', null, 'a', ['d', 'a', 'b', 'c', 'e']],
    ['to the bottom', 'b', 'e', null, ['a', 'c', 'd', 'e', 'b']],
    ['between two adjacent cards', 'a', 'c', 'd', ['b', 'c', 'a', 'd', 'e']],
    ['to the place it has', 'c', 'b', 'd', COLUMN],
    // Hidden by a filter: b, c and d between the neighbors a and e stay together after the card.
    ['between neighbors with hidden cards between them', 'e', 'a', 'd', ['a', 'e', 'b', 'c', 'd']],
    ['after a neighbor only, before hidden cards', 'e', 'a', null, ['a', 'e', 'b', 'c', 'd']],
    ['before a neighbor only, after hidden cards', 'a', null, 'e', ['b', 'c', 'd', 'a', 'e']],
  ] as const)('moves %s', (_name, card, previous, next, expected) => {
    expect(resolveMove(COLUMN, card, previous, next)).toEqual(expected);
  });

  it('places the only card of a column with no neighbor', () => {
    expect(resolveMove(['a'], 'a', null, null)).toEqual(['a']);
  });

  it.each([
    ['no neighbor in a column with other cards', 'a', null, null],
    ['a previous card outside the column', 'a', 'x', null],
    ['a next card outside the column', 'a', null, 'x'],
    ['a previous card outside the column with a next card inside', 'a', 'x', 'c'],
    ['a next card outside the column with a previous card inside', 'a', 'b', 'x'],
    ['the card itself as previous', 'a', 'a', null],
    ['the card itself as next', 'a', null, 'a'],
    ['next before previous', 'a', 'd', 'b'],
    ['the same card on both sides', 'a', 'c', 'c'],
  ] as const)('refuses %s', (_name, card, previous, next) => {
    expect(resolveMove(COLUMN, card, previous, next)).toBeNull();
  });
});
