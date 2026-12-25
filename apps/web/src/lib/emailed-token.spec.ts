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
  expect(link.linkOf('/reset-password')).toEqual({ status: 'ready', token: TOKEN });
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

  test.each<[string, Parameters<typeof failing>[0]]>([
    ['no answer', ({ ApiError }) => new ApiError(null)],
    ['a 5xx', ({ ApiError }) => new ApiError(503)],
    ['a limit', ({ ApiError }) => new ApiError(429, { code: 'RATE_LIMITED' })],
    ['a refused password', ({ ApiError }) => new ApiError(400, { code: 'VALIDATION_ERROR' })],
    ['the end of the generation', () => new DOMException('Aborted', 'AbortError')],
  ])('keeps the token after %s', async (_, failure) => {
    const { link, error, spent } = await failing(failure);
    await expect(spent).rejects.toBe(error);
    expect(link.linkOf('/verify-email')).toEqual({ status: 'ready', token: TOKEN });
  });
});

test('forgets the token', async () => {
  const link = await open(`/verify-email#token=${TOKEN}`);
  link.forgetLink();
  expect(link.linkOf('/verify-email')).toEqual({ status: 'invalid' });
});
