import { currentUserSchema } from '@workaholyx/contracts';
import { QueryClient } from '@tanstack/react-query';

const user = {
  id: '0190c1de-0000-7000-8000-000000000001',
  name: 'Test User',
  email: 'test@workaholyx.invalid',
  emailVerified: true,
  hasPassword: true,
  googleLinked: false,
};

const answer = (status: number, body: unknown, headers = {}) =>
  new Response(
    typeof body === 'string' || body === null ? body : JSON.stringify({ status, ...body }),
    { status, headers },
  );
const success = (data: unknown, status = 200) => answer(status, { data, errors: null, code: 'OK' });
const refusal = (status: number, code: string, headers = {}) =>
  answer(
    status,
    { data: null, errors: [{ code, field: 'body.name', message: 'server words' }], code },
    headers,
  );

let fetched: jest.SpiedFunction<typeof fetch>;
let client: typeof import('./client');
let generations: typeof import('../session/generation');

beforeEach(async () => {
  // The client remembers that it is outdated: every test starts with a new one.
  jest.resetModules();
  client = await import('./client');
  generations = await import('../session/generation');
  fetched = jest.spyOn(globalThis, 'fetch');
});
afterEach(() => {
  fetched.mockRestore();
});

/** The failure of a request, as plain values. */
async function failure(promise: Promise<unknown>) {
  const error: unknown = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  return error;
}

describe('request', () => {
  it('sends the version under /api and returns the data', async () => {
    fetched.mockResolvedValue(success(user));
    await expect(client.request('GET', '/me', { schema: currentUserSchema })).resolves.toEqual(
      user,
    );
    expect(fetched).toHaveBeenCalledWith(
      '/api/me',
      expect.objectContaining({ method: 'GET', headers: { 'x-client-version': '1' }, body: null }),
    );
  });

  it('sends a body as JSON', async () => {
    fetched.mockResolvedValue(success(null, 202));
    await client.request('POST', '/auth/password-reset', { body: { email: user.email } });
    expect(fetched.mock.calls[0]?.[1]).toMatchObject({
      method: 'POST',
      headers: { 'x-client-version': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: user.email }),
    });
  });

  it('accepts an answer without data where none is expected', async () => {
    fetched.mockResolvedValueOnce(answer(204, null)).mockResolvedValueOnce(success(null, 202));
    await expect(client.request('POST', '/auth/logout')).resolves.toBeUndefined();
    await expect(client.request('POST', '/me/email-verification')).resolves.toBeUndefined();
  });

  it.each([
    ['another code', () => answer(200, { data: user, errors: null, code: 'DISPUTE_RECORDED' })],
    ['a missing field', () => success({ ...user, name: undefined })],
    ['no JSON', () => answer(200, '<html>')],
    ['nothing', () => answer(204, null)],
  ])('does not take a 2xx with %s for a success', async (_name, response) => {
    fetched.mockResolvedValue(response());
    const error = await failure(client.request('GET', '/me', { schema: currentUserSchema }));
    expect(error).toMatchObject({ name: 'ApiError', code: null });
  });

  it('exposes the code, the errors and the wait of a refusal', async () => {
    fetched.mockResolvedValue(refusal(429, 'RATE_LIMITED', { 'Retry-After': '42' }));
    expect(await failure(client.request('POST', '/auth/login', { body: {} }))).toMatchObject({
      status: 429,
      code: 'RATE_LIMITED',
      errors: [{ code: 'RATE_LIMITED', field: 'body.name' }],
      retryAfter: 42,
    });
  });

  it.each([
    ['an unknown code', () => refusal(409, 'NEW_CODE'), 409],
    ['plain text of a proxy', () => answer(500, 'Internal Server Error'), 500],
  ])('keeps the status of a refusal with %s', async (_name, response, status) => {
    fetched.mockResolvedValue(response());
    expect(await failure(client.request('GET', '/me'))).toMatchObject({ status, code: null });
  });

  it('reads the code of a refusal that carries fields it does not know', async () => {
    const heard = jest.fn();
    client.clientEvents.addEventListener('unauthenticated', heard);
    const withNewFields = (status: number, code: string) => {
      const errors = [{ code, field: null, message: 'x', hint: 'new' }];
      return answer(status, { data: null, errors, code, trace: 'new' });
    };
    fetched.mockResolvedValueOnce(withNewFields(401, 'UNAUTHENTICATED'));
    expect(await failure(client.request('GET', '/me'))).toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(heard).toHaveBeenCalledTimes(1);
    fetched.mockResolvedValueOnce(withNewFields(409, 'CLIENT_OUTDATED'));
    expect(await failure(client.request('GET', '/me'))).toMatchObject({ code: 'CLIENT_OUTDATED' });
    expect(client.isClientOutdated()).toBe(true);
  });

  it('keeps the request ID and the reason of a failure', async () => {
    const id = { 'X-Request-Id': 'request-1' };
    const me = () => failure(client.request('GET', '/me', { schema: currentUserSchema }));
    fetched.mockResolvedValueOnce(refusal(409, 'ORDER_STALE', id));
    expect(await me()).toMatchObject({ code: 'ORDER_STALE', requestId: 'request-1' });
    fetched.mockResolvedValueOnce(answer(500, 'Internal Server Error', id));
    expect(await me()).toMatchObject({ requestId: 'request-1', cause: { name: 'ZodError' } });
    fetched.mockResolvedValueOnce(
      answer(200, { data: { ...user, name: 1 }, errors: null, code: 'OK' }, id),
    );
    expect(await me()).toMatchObject({
      requestId: 'request-1',
      cause: { issues: [{ path: ['data', 'name'] }] },
    });
  });

  it('writes nothing of a failure to the console', async () => {
    const levels = ['debug', 'info', 'log', 'warn', 'error'] as const;
    const written = levels.map((level) => jest.spyOn(console, level).mockImplementation());
    const id = { 'X-Request-Id': 'request-1' };
    fetched
      .mockResolvedValueOnce(refusal(409, 'ORDER_STALE', id))
      .mockResolvedValueOnce(answer(500, 'Internal Server Error', id))
      .mockResolvedValueOnce(answer(200, '<html>', id))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));
    for (let times = 0; times < 4; times += 1) {
      expect(await failure(client.request('GET', '/me'))).toMatchObject({ name: 'ApiError' });
    }
    const calls = written.flatMap((spy) => spy.mock.calls);
    written.forEach((spy) => {
      spy.mockRestore();
    });
    expect(calls).toEqual([]);
  });

  it('reports a request that got no answer, and never repeats one', async () => {
    const cause = new TypeError('Failed to fetch');
    fetched.mockRejectedValue(cause);
    expect(await failure(client.request('POST', '/auth/logout'))).toMatchObject({
      name: 'ApiError',
      status: null,
      requestId: null,
      cause,
    });
    expect(fetched).toHaveBeenCalledTimes(1);
  });
});

describe('requestAnswer', () => {
  it('returns the status beside the data', async () => {
    fetched.mockResolvedValue(success(user, 201));
    await expect(
      client.requestAnswer('POST', '/auth/register', { body: {}, schema: currentUserSchema }),
    ).resolves.toMatchObject({ data: user, status: 201 });
  });
});

describe('requestPage', () => {
  const page = (meta: unknown) =>
    answer(200, { data: [user], errors: null, code: 'OK', ...(meta !== undefined && { meta }) });
  const read = () => client.requestPage('/users', { schema: currentUserSchema });

  it('returns the rows and whether more follow', async () => {
    const meta = { nextCursor: user.id, hasMore: true, limit: 50 };
    fetched.mockResolvedValue(page(meta));
    await expect(read()).resolves.toMatchObject({ data: [user], meta });
    expect(fetched.mock.calls[0]?.[1]).toMatchObject({ method: 'GET', body: null });
  });

  it.each([
    ['missing', undefined],
    ['null', null],
    ['without hasMore', { nextCursor: null, limit: 50 }],
    ['without nextCursor', { hasMore: true, limit: 50 }],
    ['against itself: more, but no cursor', { nextCursor: null, hasMore: true, limit: 50 }],
    ['against itself: a cursor, but no more', { nextCursor: user.id, hasMore: false, limit: 50 }],
  ])('fails when the meta is %s: the list would look complete', async (_name, meta) => {
    fetched.mockResolvedValue(page(meta));
    expect(await failure(read())).toMatchObject({ name: 'ApiError', status: 200, code: null });
  });
});

describe('the end of the generation', () => {
  it('cancels a running request', async () => {
    fetched.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason as Error);
          });
        }),
    );
    const running = failure(client.request('GET', '/me', { schema: currentUserSchema }));
    generations.nextGeneration();
    expect(await running).toMatchObject({ name: 'AbortError' });
  });

  it("drops a late answer of account A: it reaches neither B's page nor a cache", async () => {
    // Ignores the abort, like an answer that was already on its way to the page.
    const held = Promise.withResolvers<Response>();
    fetched.mockReturnValue(held.promise);
    const cache = new QueryClient();
    const late = failure(
      cache.query({
        queryKey: [user.id, 'account'],
        queryFn: () => client.request('GET', '/me', { schema: currentUserSchema }),
      }),
    );
    generations.nextGeneration();
    held.resolve(success(user));

    expect(await late).toMatchObject({ name: 'AbortError' });
    expect(cache.getQueryData([user.id, 'account'])).toBeUndefined();
    cache.clear();
  });

  it('lets a late 401 of account A not touch the next session', async () => {
    const held = Promise.withResolvers<Response>();
    fetched.mockReturnValue(held.promise);
    const heard = jest.fn();
    client.clientEvents.addEventListener('unauthenticated', heard);
    const late = failure(client.request('GET', '/me'));
    generations.nextGeneration();
    held.resolve(refusal(401, 'UNAUTHENTICATED'));
    expect(await late).toMatchObject({ name: 'AbortError' });
    expect(heard).not.toHaveBeenCalled();
  });

  it('is not needed to cancel one request', async () => {
    const held = Promise.withResolvers<Response>();
    fetched.mockReturnValue(held.promise);
    const own = new AbortController();
    const cancelled = failure(client.request('GET', '/me', { signal: own.signal }));
    own.abort();
    held.resolve(success(null));
    expect(await cancelled).toMatchObject({ name: 'AbortError' });
    expect(generations.currentGeneration().signal.aborted).toBe(false);
  });
});

describe('CLIENT_OUTDATED', () => {
  it('is announced, and no change is sent after it; reads still are', async () => {
    const heard = jest.fn();
    client.clientEvents.addEventListener('outdated', heard);
    fetched.mockResolvedValueOnce(refusal(409, 'CLIENT_OUTDATED'));
    expect(client.isClientOutdated()).toBe(false);
    await failure(client.request('POST', '/auth/logout'));
    expect(client.isClientOutdated()).toBe(true);
    expect(heard).toHaveBeenCalledTimes(1);

    expect(await failure(client.request('PUT', '/me/password', { body: {} }))).toMatchObject({
      status: 409,
      code: 'CLIENT_OUTDATED',
    });
    expect(fetched).toHaveBeenCalledTimes(1);

    fetched.mockResolvedValueOnce(success(user));
    await expect(client.request('GET', '/me', { schema: currentUserSchema })).resolves.toEqual(
      user,
    );
  });
});
