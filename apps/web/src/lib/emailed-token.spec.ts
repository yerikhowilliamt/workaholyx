const TOKEN = 'A'.repeat(43);
type Link = typeof import('./emailed-token');

let address: URL;
let reload: jest.Mock;

/** Loads a page: its own copy of the module, which has read the address once. */
async function open(path: string): Promise<Link> {
  address = new URL(path, 'http://localhost');
  reload = jest.fn();
  const window = Object.assign(new EventTarget(), {
    location: {
      get hash() {
        return address.hash;
      },
      get pathname() {
        return address.pathname;
      },
      get search() {
        return address.search;
      },
      reload,
    },
    history: {
      state: { kept: true },
      replaceState(state: unknown, _: string, url: string) {
        expect(state).toEqual({ kept: true });
        address = new URL(url, address);
      },
    },
  });
  Object.assign(globalThis, { window });
  jest.resetModules();
  const link = await import('./emailed-token');
  link.takeEmailedToken();
  return link;
}

const shownAddress = () => address.pathname + address.search + address.hash;

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'window');
});

test('takes the token out of the address and keeps it for its page only', async () => {
  const link = await open(`/reset-password?from=mail#token=${TOKEN}`);
  expect(shownAddress()).toBe('/reset-password?from=mail');
  expect(link.linkOf('/reset-password')).toEqual({
    status: 'ready',
    token: TOKEN,
    unsure: false,
  });
  expect(link.linkOf('/verify-email')).toEqual({ status: 'invalid' });
});

test('drops the token of a page that asks for none', async () => {
  const link = await open(`/sign-in#token=${TOKEN}`);
  expect(shownAddress()).toBe('/sign-in');
  for (const path of ['/verify-email', '/reset-password'] as const) {
    expect(link.linkOf(path)).toEqual({ status: 'invalid' });
  }
});

// The code runs on every page: an error in it would stop the page.
test.each([
  ['', '', 'invalid'],
  ['#section', '#section', 'invalid'],
  ['#%E0%A4%A', '#%E0%A4%A', 'invalid'],
  ['#%', '#%', 'invalid'],
  ['#=&=', '#=&=', 'invalid'],
  // Named, so taken, and refused by the page for its form.
  ['#token', '', 'ready'],
  ['#token=', '', 'ready'],
  ['#token=%E0%A4%A', '', 'ready'],
])('reads the fragment %p and leaves %p', async (fragment, left, status) => {
  const link = await open(`/verify-email${fragment}`);
  expect(shownAddress()).toBe(`/verify-email${left}`);
  expect(link.linkOf('/verify-email').status).toBe(status);
});

test('loads the page again for another link in the same tab, and only for a link', async () => {
  await open('/verify-email');
  address.hash = '#section';
  window.dispatchEvent(new Event('hashchange'));
  expect(reload).not.toHaveBeenCalled();
  address.hash = `#token=${TOKEN}`;
  window.dispatchEvent(new Event('hashchange'));
  expect(reload).toHaveBeenCalledTimes(1);
});

describe('spendLink', () => {
  const failing = async (failure: (errors: typeof import('./api/errors')) => Error) => {
    const link = await open(`/verify-email#token=${TOKEN}`);
    // The copy the module under test compares with.
    const error = failure(await import('./api/errors'));
    return { link, error, spent: link.spendLink(() => Promise.reject(error)) };
  };

  test('ends the link with a success', async () => {
    const link = await open(`/verify-email#token=${TOKEN}`);
    const listener = jest.fn();
    link.subscribeToLink(listener);
    await link.spendLink(() => Promise.resolve());
    expect(link.linkOf('/verify-email')).toEqual({ status: 'used' });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  test('ends the link when the API refuses the token', async () => {
    const { link, spent } = await failing(
      ({ ApiError }) => new ApiError(400, { code: 'TOKEN_INVALID' }),
    );
    await spent;
    expect(link.linkOf('/verify-email')).toEqual({ status: 'invalid' });
  });

  // What the end of a generation rejects a request with.
  const cutOff = () => new DOMException('Aborted', 'AbortError');

  test.each<[string, boolean, Parameters<typeof failing>[0]]>([
    ['no answer', false, ({ ApiError }) => new ApiError(null)],
    ['a 5xx', false, ({ ApiError }) => new ApiError(503)],
    ['a limit', false, ({ ApiError }) => new ApiError(429, { code: 'RATE_LIMITED' })],
    [
      'a refused password',
      false,
      ({ ApiError }) => new ApiError(400, { code: 'VALIDATION_ERROR' }),
    ],
    ['the end of the generation', true, cutOff],
  ])('keeps the token after %s; unsure: %p', async (_, unsure, failure) => {
    const { link, error, spent } = await failing(failure);
    await expect(spent).rejects.toBe(error);
    expect(link.linkOf('/verify-email')).toEqual({ status: 'ready', token: TOKEN, unsure });
  });

  test('stays unsure after another failure, until the API answers', async () => {
    const { link, spent } = await failing(cutOff);
    await expect(spent).rejects.toThrow();
    const { ApiError } = await import('./api/errors');
    await expect(link.spendLink(() => Promise.reject(new ApiError(null)))).rejects.toThrow();
    expect(link.linkOf('/verify-email')).toMatchObject({ status: 'ready', unsure: true });
    await link.spendLink(() => Promise.resolve());
    expect(link.linkOf('/verify-email')).toEqual({ status: 'used' });
  });

  test('brings nothing back when the person has left the page in the meantime', async () => {
    for (const end of ['success', 'cut off'] as const) {
      const link = await open(`/verify-email#token=${TOKEN}`);
      const answer = Promise.withResolvers<undefined>();
      const spent = link.spendLink(() => answer.promise);
      link.forgetLink();
      if (end === 'success') answer.resolve(undefined);
      else answer.reject(cutOff());
      await Promise.allSettled([spent]);
      expect(link.linkOf('/verify-email')).toEqual({ status: 'invalid' });
    }
  });
});

test('forgets the token', async () => {
  const link = await open(`/verify-email#token=${TOKEN}`);
  link.forgetLink();
  expect(link.linkOf('/verify-email')).toEqual({ status: 'invalid' });
});

// The browser can keep the whole page, this module included, for its back button.
test('forgets the token when the browser leaves the page', async () => {
  const link = await open(`/verify-email#token=${TOKEN}`);
  window.dispatchEvent(new Event('pagehide'));
  expect(link.linkOf('/verify-email')).toEqual({ status: 'invalid' });
});
