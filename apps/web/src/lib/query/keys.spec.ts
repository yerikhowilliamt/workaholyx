import { setImmediate as nextTurn } from 'node:timers/promises';
import { onlineManager, type QueryClient, QueryObserver } from '@tanstack/react-query';
import { ApiError } from '../api/errors';
import type { Session, SignedIn } from '../session/session';
import { cacheKey, createQueryClient } from './keys';

const user = { id: 'user-a' } as SignedIn['user'];

describe('cacheKey', () => {
  it('starts with the user, then the scope', () => {
    expect(cacheKey({ status: 'verified', user }, 'account', 'settings')).toEqual([
      'user-a',
      'account',
      'settings',
    ]);
  });

  it('cannot be built without a signed-in user', () => {
    const signedOut: Session = { status: 'signed-out' };
    // @ts-expect-error The compiler refuses it first.
    expect(() => cacheKey(signedOut, 'account')).toThrow(TypeError);
  });
});

describe('createQueryClient', () => {
  let client: QueryClient;
  beforeEach(() => {
    client = createQueryClient();
    client.mount();
  });
  afterEach(() => {
    onlineManager.setOnline(true);
    client.unmount();
    client.clear();
  });

  it.each([
    ['a 4xx', new ApiError(409, { code: 'ORDER_STALE' }), 1],
    ['a rate limit', new ApiError(429, { code: 'RATE_LIMITED', retryAfter: 1 }), 1],
    ['an answer in an unknown form', new ApiError(200), 1],
    ['the end of the generation', new DOMException('', 'AbortError'), 1],
    ['a 5xx', new ApiError(503), 3],
    ['no answer', new ApiError(null), 3],
  ])('reads again after %s: %#', async (_name, error, times) => {
    const queryFn = jest.fn().mockRejectedValue(error);
    await expect(client.query({ queryKey: ['x'], queryFn, retryDelay: 0 })).rejects.toBe(error);
    expect(queryFn).toHaveBeenCalledTimes(times);
  });

  it('shows the error of a read made offline, and reads again when online', async () => {
    const error = new ApiError(409, { code: 'ORDER_STALE' });
    const queryFn = jest.fn().mockRejectedValueOnce(error).mockResolvedValue('new');
    onlineManager.setOnline(false);
    const observer = new QueryObserver(client, { queryKey: ['x'], queryFn });
    const stop = observer.subscribe(() => undefined);
    await nextTurn();
    expect(observer.getCurrentResult()).toMatchObject({ status: 'error', error });

    onlineManager.setOnline(true);
    await nextTurn();
    expect(observer.getCurrentResult()).toMatchObject({ status: 'success', data: 'new' });
    expect(queryFn).toHaveBeenCalledTimes(2);
    stop();
  });

  it.each([true, false])('sends a change once, online: %s', async (online) => {
    onlineManager.setOnline(online);
    const mutationFn = jest.fn().mockRejectedValue(new ApiError(null));
    const mutation = client.getMutationCache().build(client, { mutationFn, retryDelay: 0 });
    const outcome = mutation.execute(undefined).catch((error: unknown) => error);
    expect(await outcome).toBeInstanceOf(ApiError);
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    await client.resumePausedMutations();
    expect(mutationFn).toHaveBeenCalledTimes(1);
  });
});
