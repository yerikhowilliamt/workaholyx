import type { QueryClient } from '@tanstack/react-query';
import { currentUserSchema } from '@workaholyx/contracts';

const account = (last: number) => ({
  id: `0190c1de-0000-7000-8000-00000000000${String(last)}`,
  name: `Test User ${String(last)}`,
  email: `test-${String(last)}@workaholyx.invalid`,
  emailVerified: true,
  hasPassword: true,
  googleLinked: false,
});
const A = account(1);
const signedIn = (data: object) => Response.json({ data, errors: null, code: 'OK', status: 200 });

let fetched: jest.SpiedFunction<typeof fetch>;
let change: typeof import('./change');
let session: typeof import('./session');
let generations: typeof import('./generation');
let errors: typeof import('../api/errors');

beforeEach(async () => {
  jest.resetModules();
  change = await import('./change');
  session = await import('./session');
  generations = await import('./generation');
  errors = await import('../api/errors');
  fetched = jest.spyOn(globalThis, 'fetch');
});
afterEach(() => {
  fetched.mockRestore();
});

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );

describe('guarded', () => {
  it('sends only after /me has named the person on the page, and gives back the answer', async () => {
    const me = Promise.withResolvers<Response>();
    fetched.mockReturnValue(me.promise);
    const send = jest.fn(() => Promise.resolve('answer'));
    const sent = change.guarded(A.id, send);
    await new Promise((resolve) => setImmediate(resolve));
    expect(fetched.mock.calls.map(([url]) => url)).toEqual(['/api/me']);
    expect(send).not.toHaveBeenCalled();
    me.resolve(signedIn(A));
    await expect(sent).resolves.toBe('answer');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('sends nothing for somebody else, and changes to that person', async () => {
    const B = account(2);
    fetched.mockResolvedValue(signedIn(B));
    const send = jest.fn(() => Promise.resolve());
    expect(await failure(change.guarded(A.id, send))).toMatchObject({ name: 'AbortError' });
    expect(send).not.toHaveBeenCalled();
    expect(session.currentSession()).toEqual({
      status: 'verified',
      user: currentUserSchema.parse(B),
    });
  });

  it('sends nothing when the session ends just after the answer', async () => {
    fetched.mockResolvedValue(signedIn(A));
    // Heard while the answer is on its way through the promises of the read.
    jest.spyOn(session, 'isSamePerson').mockImplementation(() => {
      generations.nextGeneration();
      return Promise.resolve(true);
    });
    const send = jest.fn(() => Promise.resolve());
    expect(await failure(change.guarded(A.id, send))).toMatchObject({ name: 'AbortError' });
    expect(send).not.toHaveBeenCalled();
  });

  it.each<[string, () => Promise<Response>]>([
    ['gets no answer', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['fails with a 500', () => Promise.resolve(new Response('Error', { status: 500 }))],
  ])('sends nothing when /me %s, and says so', async (_name, answer) => {
    fetched.mockImplementation(answer);
    const send = jest.fn(() => Promise.resolve());
    const error = await failure(change.guarded(A.id, send));
    expect(errors.errorText(error)).toMatch(/^Nothing was sent, /);
    expect(send).not.toHaveBeenCalled();
  });
});

/** A query on the screen whose reads end only when `answer()` is called. */
async function observed(cache: QueryClient, key: string) {
  const { QueryObserver } = await import('@tanstack/react-query');
  const reads: { signal: AbortSignal; answer: () => void }[] = [];
  const observer = new QueryObserver(cache, {
    queryKey: [key],
    queryFn: ({ signal }) =>
      new Promise<string>((resolve) => {
        reads.push({
          signal,
          answer: () => {
            resolve(key);
          },
        });
      }),
  });
  observer.subscribe(() => undefined);
  return reads;
}

describe('useChange', () => {
  const turn = () => new Promise((resolve) => setImmediate(resolve));

  it('has started the reads that follow a change when the change has ended, as <Leave> needs', async () => {
    const actual = await import('@tanstack/react-query');
    const cache = new actual.QueryClient();
    jest.resetModules();
    jest.doMock('@tanstack/react-query', () => ({ ...actual, useQueryClient: () => cache }));
    const { useChange } = await import('./change');
    fetched.mockResolvedValue(signedIn(A));
    const page = await observed(cache, 'page');
    page[0]?.answer();
    await turn();
    // A list beside it, read for the first time.
    const list = await observed(cache, 'list');

    await useChange(currentUserSchema.parse(A))(() => Promise.resolve());
    // What <Leave> does with the page it leaves: the read that follows the change is given up.
    void cache.cancelQueries({ queryKey: ['page'] });
    await turn();

    expect(page.slice(1).map(({ signal }) => signal.aborted)).toEqual([true]);
    // The list is read anew: what it was reading can be from before the change.
    expect(list.map(({ signal }) => signal.aborted)).toEqual([true, false]);
    cache.clear();
    jest.dontMock('@tanstack/react-query');
  });
});
