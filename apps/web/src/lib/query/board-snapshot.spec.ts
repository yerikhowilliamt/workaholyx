import { type QueryClient, replaceEqualDeep } from '@tanstack/react-query';
import { newerSnapshot } from './board-snapshot';
import { createQueryClient } from './keys';

const snapshot = (boardRevision: number, title: string, id = 'board-a') => ({
  board: { id, boardRevision },
  columns: [{ status: 'TO_DO', cards: [{ title }] }],
});

describe('newerSnapshot', () => {
  it('keeps what is shown when an older snapshot of the same board arrives', () => {
    const shown = snapshot(2, 'New');
    expect(newerSnapshot(shown, snapshot(1, 'Old'))).toBe(shown);
  });

  it.each([
    ['a newer snapshot', snapshot(2, 'Old'), snapshot(3, 'New')],
    ['another state at the same revision', snapshot(2, 'Old'), snapshot(2, 'New')],
    ['another board at a lower revision', snapshot(2, 'Old'), snapshot(1, 'New', 'board-b')],
    ['the first answer', undefined, snapshot(1, 'New')],
    ['a refusal', snapshot(2, 'Old'), 'NOT_FOUND'],
    ['an older snapshot after a refusal', 'FORBIDDEN', snapshot(1, 'New')],
    ['an answer that names a board without its revision', { board: null }, { board: { id: 'x' } }],
    ['a list', { pages: [1, 2] }, { pages: [1] }],
    ['nothing', snapshot(2, 'Old'), null],
  ])('takes %s', (_name, shown, answer) => {
    expect(newerSnapshot(shown, answer)).toEqual(answer);
  });

  it('keeps what is shown when an older version of the same card arrives', () => {
    const shown = { id: 'card-a', version: 2, title: 'New' };
    expect(newerSnapshot(shown, { id: 'card-a', version: 1, title: 'Old' })).toBe(shown);
  });

  it.each([
    ['a newer version of a card', { id: 'card-a', version: 3, title: 'New' }],
    ['another state at the same version', { id: 'card-a', version: 2, title: 'New' }],
    ['another card at a lower version', { id: 'card-b', version: 1, title: 'New' }],
    ['a refusal of a card', 'NOT_FOUND'],
  ])('takes %s', (_name, answer) => {
    expect(newerSnapshot({ id: 'card-a', version: 2, title: 'Old' }, answer)).toEqual(answer);
  });

  it('keeps the parts that did not change, as the library does', () => {
    const shown = snapshot(1, 'Same');
    const answer = snapshot(2, 'Same');
    const kept = newerSnapshot(shown, answer) as typeof shown;
    expect(kept.columns).toBe(shown.columns);
    expect(kept).toEqual(replaceEqualDeep(shown, answer));
  });
});

describe('the cache', () => {
  let client: QueryClient;
  beforeEach(() => {
    client = createQueryClient();
  });
  afterEach(() => {
    client.clear();
  });

  it('keeps the rule when another reader of the same key set its options last', async () => {
    const queryKey = ['user-a', 'board-a', 'board'];
    const read = (answer: object) =>
      client.query({ queryKey, staleTime: 0, queryFn: () => Promise.resolve(answer) });
    await read(snapshot(2, 'New'));
    await read(snapshot(1, 'Old'));
    expect(client.getQueryData(queryKey)).toEqual(snapshot(2, 'New'));
  });
});
