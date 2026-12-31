import { setImmediate as nextTurn } from 'node:timers/promises';
import { currentUserSchema } from '@workaholyx/contracts';

const account = (last: number, changes = {}) => ({
  id: `0190c1de-0000-7000-8000-00000000000${String(last)}`,
  name: `Test User ${String(last)}`,
  email: `test-${String(last)}@workaholyx.invalid`,
  emailVerified: true,
  hasPassword: true,
  googleLinked: false,
  ...changes,
});
const A = account(1);
const B = account(2);

const signedIn = (data: object) => Response.json({ data, errors: null, code: 'OK', status: 200 });
const refused = (status: number, code: string) =>
  Response.json(
    { data: null, errors: [{ code, field: null, message: 'x' }], code, status },
    { status },
  );

interface Tab {
  readonly session: typeof import('./session');
  readonly client: typeof import('../api/client');
  readonly generation: typeof import('./generation');
  readonly window: EventTarget;
}

let me: () => Response | Promise<Response>;
let requests: string[];
let fetched: jest.SpiedFunction<typeof fetch>;
const stops: (() => void)[] = [];

/** A tab: its own copy of the modules. All tabs share the API and the message channel. */
async function openTab(): Promise<Tab> {
  jest.resetModules();
  const window = new EventTarget();
  Object.assign(globalThis, { window });
  const tab = {
    session: await import('./session'),
    client: await import('../api/client'),
    generation: await import('./generation'),
    window,
  };
  stops.push(tab.session.watchSession());
  await settled();
  return tab;
}

/** Lets every answer and message that is on its way arrive. */
async function settled(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await nextTurn();
}

const shown = ({ session }: Tab) => session.currentSession();

beforeEach(() => {
  requests = [];
  me = () => signedIn(A);
  fetched = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    requests.push(`${init?.method ?? ''} ${url as string}`);
    if (url === '/api/me') return me();
    if (url === '/api/auth/logout') return new Response(null, { status: 204 });
    return refused(401, 'INVALID_CREDENTIALS');
  });
});
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  jest.restoreAllMocks();
  Reflect.deleteProperty(globalThis, 'window');
});

describe('reading /me', () => {
  it.each([
    ['verified', () => signedIn(A), { status: 'verified', user: A }],
    [
      'unverified',
      () => signedIn(account(1, { emailVerified: false })),
      { status: 'unverified', user: account(1, { emailVerified: false }) },
    ],
    ['signed out', () => refused(401, 'UNAUTHENTICATED'), { status: 'signed-out' }],
    [
      'unreachable, by a 500',
      () => new Response('Error', { status: 500 }),
      { status: 'unreachable' },
    ],
    ['unreachable, by no answer', () => Promise.reject(new TypeError()), { status: 'unreachable' }],
  ])('shows %s', async (_name, answer, expected) => {
    me = answer;
    expect(shown(await openTab())).toMatchObject(expected);
  });

  it.each([
    ['gets no answer', () => Promise.reject(new TypeError())],
    ['fails with a 500', () => new Response('Error', { status: 500 })],
  ])('keeps the page when a later read %s', async (_name, answer) => {
    const tab = await openTab();
    me = answer;
    tab.window.dispatchEvent(new Event('focus'));
    await settled();
    expect(requests).toEqual(['GET /api/me', 'GET /api/me']);
    expect(shown(tab)).toMatchObject({ status: 'verified', user: A });
  });

  it('takes the newest of two reads, whatever the order of the answers', async () => {
    const tab = await openTab();
    const older = Promise.withResolvers<Response>();
    me = () => older.promise;
    const first = tab.session.refreshSession();
    me = () => signedIn(account(1, { name: 'New Name' }));
    await tab.session.refreshSession();
    older.resolve(signedIn(A));
    await first;
    expect(shown(tab)).toMatchObject({ user: { name: 'New Name' } });
  });
});

describe('the generation', () => {
  const triggers: [string, string, (tab: Tab) => unknown][] = [
    [
      'a sign-in',
      'verified',
      ({ session }) => {
        session.startSession(B);
      },
    ],
    ['a sign-out', 'signed-out', ({ session }) => session.signOut()],
    [
      'a 401 on a session route',
      'signed-out',
      ({ session }) => {
        me = () => refused(401, 'UNAUTHENTICATED');
        return session.refreshSession();
      },
    ],
    [
      'another user from /me',
      'verified',
      ({ window }) => {
        me = () => signedIn(B);
        window.dispatchEvent(new Event('focus'));
      },
    ],
    [
      'a page back from the cache of the browser',
      'verified',
      ({ window }) => {
        me = () => signedIn(B);
        window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
      },
    ],
  ];

  it.each(triggers)('ends with %s, before anything new shows', async (_name, status, trigger) => {
    const tab = await openTab();
    const old = tab.generation.currentGeneration();
    // What the page shows at the moment the old generation ends.
    let shownAtTheEnd: unknown;
    old.signal.addEventListener('abort', () => {
      shownAtTheEnd = shown(tab);
    });
    await trigger(tab);
    await settled();

    expect(shownAtTheEnd).toMatchObject({ user: A });
    expect(tab.generation.currentGeneration().id).not.toBe(old.id);
    expect(shown(tab)).toMatchObject(status === 'verified' ? { status, user: B } : { status });
  });

  it('goes on when the same person is read again or a password is wrong', async () => {
    const tab = await openTab();
    const { id } = tab.generation.currentGeneration();
    tab.window.dispatchEvent(new Event('focus'));
    await settled();
    await expect(
      tab.client.request('PUT', '/me/password', { body: {}, schema: currentUserSchema }),
    ).rejects.toMatchObject({ status: 401, code: 'INVALID_CREDENTIALS' });
    expect(tab.generation.currentGeneration().id).toBe(id);
    expect(shown(tab)).toMatchObject({ status: 'verified', user: A });
  });

  it('goes on when nobody was signed in: what is typed in the sign-in form stays', async () => {
    me = () => refused(401, 'UNAUTHENTICATED');
    const tab = await openTab();
    const { id } = tab.generation.currentGeneration();
    tab.window.dispatchEvent(new Event('focus'));
    await settled();
    expect(requests).toEqual(['GET /api/me', 'GET /api/me']);
    expect(tab.generation.currentGeneration().id).toBe(id);
    expect(shown(tab)).toEqual({ status: 'signed-out' });
  });

  it.each([
    ['by itself', () => undefined],
    [
      'after a sign-out whose answer was lost',
      async (tab: Tab) => {
        me = () => signedIn(A);
        await tab.session.refreshSession();
        fetched.mockRejectedValueOnce(new TypeError());
        await expect(tab.session.signOut()).rejects.toMatchObject({ status: null });
        me = () => refused(401, 'UNAUTHENTICATED');
        await tab.session.refreshSession();
      },
    ],
  ])('ends when /me finds somebody after nobody was signed in, %s', async (_name, signedOut) => {
    me = () => refused(401, 'UNAUTHENTICATED');
    const tab = await openTab();
    await signedOut(tab);
    expect(shown(tab)).toEqual({ status: 'signed-out' });
    const { signal } = tab.generation.currentGeneration();
    const messages = jest.spyOn(BroadcastChannel.prototype, 'postMessage');
    // A request of the time before, for example one that uses an emailed link.
    fetched.mockReturnValueOnce(new Promise(() => undefined));
    void tab.client.request('POST', '/auth/password-reset/confirm').catch(() => undefined);
    let shownAtTheEnd: unknown;
    signal.addEventListener('abort', () => (shownAtTheEnd = shown(tab)));

    me = () => signedIn(B);
    tab.window.dispatchEvent(new Event('focus'));
    await settled();
    expect(fetched.mock.calls.at(-2)?.[1]?.signal?.aborted).toBe(true);
    expect(shownAtTheEnd).toEqual({ status: 'signed-out' });
    expect(shown(tab)).toMatchObject({ status: 'verified', user: B });
    // Learned, not done here.
    expect(messages).not.toHaveBeenCalled();
  });

  it.each([
    ['the first read', 1],
    ['a read after one that failed', 2],
  ])('goes on when %s finds who is signed in', async (_name, reads) => {
    if (reads === 2) me = () => Promise.reject(new TypeError());
    else me = () => new Promise(() => undefined);
    const tab = await openTab();
    const { id } = tab.generation.currentGeneration();
    expect(shown(tab)).toMatchObject({ status: reads === 2 ? 'unreachable' : 'loading' });
    me = () => signedIn(A);
    await tab.session.refreshSession();
    expect(shown(tab)).toMatchObject({ status: 'verified', user: A });
    expect(tab.generation.currentGeneration().id).toBe(id);
  });

  it('stays signed in when the sign-out fails', async () => {
    const tab = await openTab();
    fetched.mockRejectedValueOnce(new TypeError());
    await expect(tab.session.signOut()).rejects.toMatchObject({ status: null });
    expect(shown(tab)).toMatchObject({ status: 'verified', user: A });
  });
});

describe('two tabs', () => {
  it.each([
    [
      'sign-in',
      (tab: Tab) => {
        me = () => signedIn(B);
        tab.session.startSession(B);
      },
      { status: 'verified', user: B },
    ],
    [
      'sign-out',
      async (tab: Tab) => {
        me = () => refused(401, 'UNAUTHENTICATED');
        await tab.session.signOut();
      },
      { status: 'signed-out' },
    ],
  ])('a %s in one makes the other leave the old account', async (_name, change, expected) => {
    const messages = jest.spyOn(BroadcastChannel.prototype, 'postMessage');
    const one = await openTab();
    const other = await openTab();
    const old = other.generation.currentGeneration();
    requests = [];

    await change(one);
    await settled();

    expect(old.signal.aborted).toBe(true);
    expect(shown(other)).toMatchObject(expected);
    expect(shown(one)).toMatchObject(expected);
    // One message, without who, and one read by the tab that heard it: no answer to an answer.
    expect(messages.mock.calls).toEqual([['session changed']]);
    expect(requests.filter((request) => request === 'GET /api/me')).toHaveLength(1);
  });

  it.each([
    [
      'the answer of the first attempt was lost',
      async (tab: Tab) => {
        fetched.mockRejectedValueOnce(new TypeError());
        await expect(tab.session.signOut()).rejects.toMatchObject({ status: null });
        me = () => refused(401, 'UNAUTHENTICATED');
        fetched.mockResolvedValueOnce(refused(401, 'UNAUTHENTICATED'));
        await tab.session.signOut();
      },
    ],
    [
      'another request gets the 401 first',
      async (tab: Tab) => {
        // Never answers; ends with the generation, as a real request does.
        fetched.mockImplementationOnce(
          (_url, init) =>
            new Promise((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => {
                reject(init.signal?.reason as Error);
              });
            }),
        );
        const signingOut = tab.session.signOut();
        me = () => refused(401, 'UNAUTHENTICATED');
        tab.window.dispatchEvent(new Event('focus'));
        await signingOut;
      },
    ],
  ])('a sign-out is told once when %s', async (_name, signOut) => {
    const messages = jest.spyOn(BroadcastChannel.prototype, 'postMessage');
    const one = await openTab();
    const other = await openTab();
    await signOut(one);
    await settled();
    expect(shown(one)).toEqual({ status: 'signed-out' });
    expect(shown(other)).toEqual({ status: 'signed-out' });
    expect(messages).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['nobody is signed in any more', () => refused(401, 'UNAUTHENTICATED'), 'signed-out', 1],
    ['somebody is signed in', () => signedIn(B), 'verified', 0],
    ['the server is not reached', () => Promise.reject(new TypeError()), 'unreachable', 0],
  ])(
    'a sign-out overtaken by another tab ends without an error when %s',
    async (_name, answer, status, told) => {
      const tab = await openTab();
      fetched.mockImplementationOnce(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(init.signal?.reason as Error);
            });
          }),
      );
      const signingOut = tab.session.signOut();
      me = answer;
      const other = new BroadcastChannel('workaholyx-session');
      const messages = jest.spyOn(BroadcastChannel.prototype, 'postMessage');
      other.postMessage('session changed');
      other.close();
      await expect(signingOut).resolves.toBeUndefined();
      await settled();
      expect(shown(tab)).toMatchObject({ status });
      expect(messages).toHaveBeenCalledTimes(1 + told);
    },
  );

  it('a sign-out whose answer was lost is told when a later read of /me shows it', async () => {
    const messages = jest.spyOn(BroadcastChannel.prototype, 'postMessage');
    const one = await openTab();
    const other = await openTab();
    fetched.mockRejectedValueOnce(new TypeError());
    await expect(one.session.signOut()).rejects.toMatchObject({ status: null });
    me = () => refused(401, 'UNAUTHENTICATED');
    one.window.dispatchEvent(new Event('focus'));
    await settled();
    expect(shown(one)).toEqual({ status: 'signed-out' });
    expect(shown(other)).toEqual({ status: 'signed-out' });
    one.window.dispatchEvent(new Event('focus'));
    await settled();
    expect(messages.mock.calls).toEqual([['session changed']]);
  });

  it.each([
    ['a lost answer, then CLIENT_OUTDATED', [null, refused(409, 'CLIENT_OUTDATED')]],
    ['a lost answer, then INTERNAL_ERROR', [null, refused(500, 'INTERNAL_ERROR')]],
    ['one INTERNAL_ERROR', [refused(500, 'INTERNAL_ERROR')]],
  ])('a sign-out that had worked is told once after %s', async (_name, answers) => {
    const messages = jest.spyOn(BroadcastChannel.prototype, 'postMessage');
    const one = await openTab();
    const other = await openTab();
    for (const answer of answers) {
      if (answer === null) fetched.mockRejectedValueOnce(new TypeError());
      else fetched.mockResolvedValueOnce(answer);
      await expect(one.session.signOut()).rejects.toMatchObject({ name: 'ApiError' });
      expect(shown(one)).toMatchObject({ status: 'verified', user: A });
    }
    me = () => refused(401, 'UNAUTHENTICATED');
    one.window.dispatchEvent(new Event('focus'));
    await settled();
    one.window.dispatchEvent(new Event('focus'));
    await settled();
    expect([shown(one), shown(other)]).toEqual([
      { status: 'signed-out' },
      { status: 'signed-out' },
    ]);
    expect(messages.mock.calls).toEqual([['session changed']]);
  });

  it('a read of /me sent before the sign-out does not make it forgotten', async () => {
    const messages = jest.spyOn(BroadcastChannel.prototype, 'postMessage');
    const one = await openTab();
    const early = Promise.withResolvers<Response>();
    me = () => early.promise;
    one.window.dispatchEvent(new Event('focus'));
    const logout = Promise.withResolvers<Response>();
    fetched.mockImplementationOnce(() => logout.promise);
    const signingOut = one.session.signOut();
    early.resolve(signedIn(A));
    await settled();
    logout.reject(new TypeError());
    await expect(signingOut).rejects.toMatchObject({ status: null });
    me = () => refused(401, 'UNAUTHENTICATED');
    one.window.dispatchEvent(new Event('focus'));
    await settled();
    expect(messages.mock.calls).toEqual([['session changed']]);
  });

  it('an overtaken sign-out is told once, also when a focus replaces its read of /me', async () => {
    const one = await openTab();
    const untilAborted = (_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason as Error);
        });
      });
    fetched.mockImplementation(untilAborted);
    const signingOut = one.session.signOut();
    const other = new BroadcastChannel('workaholyx-session');
    other.postMessage('session changed');
    other.close();
    await settled();
    expect(shown(one)).toEqual({ status: 'loading' });
    const messages = jest.spyOn(BroadcastChannel.prototype, 'postMessage');
    fetched.mockImplementation(() => Promise.resolve(refused(401, 'UNAUTHENTICATED')));
    one.window.dispatchEvent(new Event('focus'));
    await expect(signingOut).resolves.toBeUndefined();
    await settled();
    expect(shown(one)).toEqual({ status: 'signed-out' });
    one.window.dispatchEvent(new Event('focus'));
    await settled();
    expect(messages.mock.calls).toEqual([['session changed']]);
  });

  it('an overtaken sign-out does not make a later 401 of the next account one', async () => {
    const one = await openTab();
    fetched.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason as Error);
          });
        }),
    );
    const signingOut = one.session.signOut();
    me = () => signedIn(B);
    const other = new BroadcastChannel('workaholyx-session');
    other.postMessage('session changed');
    other.close();
    await signingOut;
    expect(shown(one)).toMatchObject({ status: 'verified', user: B });
    const messages = jest.spyOn(BroadcastChannel.prototype, 'postMessage');
    me = () => refused(401, 'UNAUTHENTICATED');
    await one.session.refreshSession();
    expect(shown(one)).toEqual({ status: 'signed-out' });
    expect(messages).not.toHaveBeenCalled();
  });

  it('a refused sign-out does not make a later 401 one', async () => {
    const messages = jest.spyOn(BroadcastChannel.prototype, 'postMessage');
    const one = await openTab();
    fetched.mockResolvedValueOnce(refused(429, 'RATE_LIMITED'));
    await expect(one.session.signOut()).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    me = () => refused(401, 'UNAUTHENTICATED');
    await one.session.refreshSession();
    expect(shown(one)).toEqual({ status: 'signed-out' });
    expect(messages).not.toHaveBeenCalled();
  });

  it('a tab that hears the message leaves the old account before /me answers', async () => {
    const one = await openTab();
    const other = await openTab();
    const held = Promise.withResolvers<Response>();
    me = () => held.promise;
    await one.session.signOut();
    await settled();
    expect(shown(other)).toEqual({ status: 'loading' });
    held.reject(new TypeError());
    await settled();
    expect(shown(other)).toMatchObject({ status: 'unreachable' });
  });

  it('a session that ended by itself is not told, so tabs never set each other off', async () => {
    const messages = jest.spyOn(BroadcastChannel.prototype, 'postMessage');
    const one = await openTab();
    await openTab();
    me = () => refused(401, 'UNAUTHENTICATED');
    await one.session.refreshSession();
    await settled();
    expect(shown(one)).toEqual({ status: 'signed-out' });
    expect(messages).not.toHaveBeenCalled();
  });
});

describe('why the session ended', () => {
  const nobody = () => refused(401, 'UNAUTHENTICATED');
  const back = ({ window }: Tab) =>
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
  const focus = ({ window }: Tab) => window.dispatchEvent(new Event('focus'));
  const message = () => {
    const other = new BroadcastChannel('workaholyx-session');
    other.postMessage('session changed');
    other.close();
  };
  /** A sign-out that ended the session, but whose answer never arrived. */
  async function lostSignOut({ session }: Tab): Promise<void> {
    fetched.mockRejectedValueOnce(new TypeError());
    await expect(session.signOut()).rejects.toMatchObject({ status: null });
  }

  it.each<[string, (tab: Tab) => unknown]>([
    ['a sign-out', ({ session }) => session.signOut()],
    [
      'a sign-out answered with a 401',
      ({ session }) => {
        fetched.mockResolvedValueOnce(nobody());
        return session.signOut();
      },
    ],
    [
      'a sign-out without an answer, and a later 401',
      async (tab) => {
        await lostSignOut(tab);
        me = nobody;
        focus(tab);
      },
    ],
    [
      'a sign-out without an answer, and the way back from the page cache',
      async (tab) => {
        await lostSignOut(tab);
        me = nobody;
        back(tab);
      },
    ],
    [
      'a sign-out in another tab',
      () => {
        me = nobody;
        message();
      },
    ],
    [
      'a sign-out in another tab, while the server is not reached at first',
      async (tab) => {
        me = () => Promise.reject(new TypeError());
        message();
        await settled();
        expect(shown(tab)).toMatchObject({ status: 'unreachable' });
        me = nobody;
        focus(tab);
      },
    ],
  ])('was asked for: %s', async (_name, end) => {
    const tab = await openTab();
    await end(tab);
    me = nobody;
    await settled();
    expect(shown(tab)).toEqual({ status: 'signed-out' });
    expect(tab.session.signOutWasAsked()).toBe(true);
    // Read again, nobody is there still, and the reason stays.
    focus(tab);
    await settled();
    expect(tab.session.signOutWasAsked()).toBe(true);
  });

  it.each<[string, (tab: Tab) => unknown]>([
    ['by itself', focus],
    ['by itself, seen on the way back from the page cache', back],
    [
      'after a sign-out that was refused',
      async (tab) => {
        fetched.mockResolvedValueOnce(refused(429, 'RATE_LIMITED'));
        await expect(tab.session.signOut()).rejects.toMatchObject({ code: 'RATE_LIMITED' });
        focus(tab);
      },
    ],
    [
      'after the sign-out of somebody else before',
      async (tab) => {
        await tab.session.signOut();
        tab.session.startSession(B);
        focus(tab);
      },
    ],
    [
      'after a sign-in in another tab',
      async (tab) => {
        me = () => signedIn(B);
        message();
        await settled();
        expect(shown(tab)).toMatchObject({ user: B });
        me = nobody;
        focus(tab);
      },
    ],
  ])('was not asked for: %s', async (_name, end) => {
    const tab = await openTab();
    me = nobody;
    await end(tab);
    await settled();
    expect(shown(tab)).toEqual({ status: 'signed-out' });
    expect(tab.session.signOutWasAsked()).toBe(false);
  });

  it('a sign-out without an answer is told once after the way back from the page cache', async () => {
    const messages = jest.spyOn(BroadcastChannel.prototype, 'postMessage');
    const one = await openTab();
    const other = await openTab();
    await lostSignOut(one);
    me = nobody;
    back(one);
    // A browser gives the page the focus too, which replaces the read of /me.
    focus(one);
    await settled();
    expect([shown(one), shown(other)]).toEqual([
      { status: 'signed-out' },
      { status: 'signed-out' },
    ]);
    expect(messages.mock.calls).toEqual([['session changed']]);
  });

  it('the way back from the page cache without a sign-out is told to nobody', async () => {
    const messages = jest.spyOn(BroadcastChannel.prototype, 'postMessage');
    const tab = await openTab();
    me = nobody;
    back(tab);
    await settled();
    expect(shown(tab)).toEqual({ status: 'signed-out' });
    expect(messages).not.toHaveBeenCalled();
  });

  it.each<[string, (tab: Tab) => Promise<void>]>([
    [
      'the way back from the page cache',
      async (tab) => {
        await lostSignOut(tab);
        me = () => signedIn(B);
        back(tab);
      },
    ],
    [
      'that way back, with the focus beside it',
      async (tab) => {
        await lostSignOut(tab);
        me = () => signedIn(B);
        back(tab);
        focus(tab);
      },
    ],
    [
      'the way back while the server is not reached',
      async (tab) => {
        await lostSignOut(tab);
        me = () => Promise.reject(new TypeError());
        back(tab);
        await settled();
        me = () => signedIn(B);
        focus(tab);
      },
    ],
    [
      'a focus while the sign-out is under way',
      async (tab) => {
        fetched.mockImplementationOnce(
          (_url, init) =>
            new Promise((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => {
                reject(init.signal?.reason as Error);
              });
            }),
        );
        const signingOut = tab.session.signOut();
        me = () => signedIn(B);
        focus(tab);
        await signingOut;
      },
    ],
  ])('an open sign-out is not taken for the next account: %s', async (_name, change) => {
    const tab = await openTab();
    await change(tab);
    await settled();
    expect(shown(tab)).toMatchObject({ status: 'verified', user: B });
    const messages = jest.spyOn(BroadcastChannel.prototype, 'postMessage');
    me = nobody;
    focus(tab);
    await settled();
    expect(shown(tab)).toEqual({ status: 'signed-out' });
    expect(tab.session.signOutWasAsked()).toBe(false);
    expect(messages).not.toHaveBeenCalled();
  });
});

describe('a sign-out without an answer', () => {
  const nobody = () => refused(401, 'UNAUTHENTICATED');
  const focus = ({ window }: Tab) => window.dispatchEvent(new Event('focus'));
  const message = () => {
    const other = new BroadcastChannel('workaholyx-session');
    other.postMessage('session changed');
    other.close();
  };
  /** The sign-out gets no answer, nor does the read of `/me` after it, until it is aborted. */
  function loseSignOut({ session }: Tab) {
    const asked = Promise.withResolvers<undefined>();
    fetched.mockRejectedValueOnce(new TypeError()).mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason as Error);
          });
          asked.resolve(undefined);
        }),
    );
    return { signingOut: session.signOut(), asked: asked.promise };
  }

  it.each<[string, () => Response | Promise<Response>]>([
    ['a lost answer', () => Promise.reject(new TypeError())],
    ['INTERNAL_ERROR', () => refused(500, 'INTERNAL_ERROR')],
    ['an answer of the proxy', () => new Response('Bad gateway', { status: 502 })],
  ])('that had worked ends as one with an answer: %s', async (_name, answer) => {
    const messages = jest.spyOn(BroadcastChannel.prototype, 'postMessage');
    const [one, other] = [await openTab(), await openTab()];
    me = nobody;
    fetched.mockImplementationOnce(() => Promise.resolve(answer()));
    await expect(one.session.signOut()).resolves.toBeUndefined();
    await settled();
    for (const tab of [one, other]) {
      expect(shown(tab)).toEqual({ status: 'signed-out' });
      expect(tab.session.signOutWasAsked()).toBe(true);
    }
    expect(messages.mock.calls).toEqual([['session changed']]);
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ['never arrived', () => signedIn(A)],
    ['is unknown, because the server is not reached', () => Promise.reject(new TypeError())],
  ])('rejects with its own failure when it %s', async (_name, answer) => {
    const tab = await openTab();
    me = answer;
    fetched.mockResolvedValueOnce(refused(500, 'INTERNAL_ERROR'));
    await expect(tab.session.signOut()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(shown(tab)).toMatchObject({ status: 'verified', user: A });
  });

  // The generation stays with the focus, so the page can show the error. After a message the page
  // is built again, and shows by itself who is signed in.
  it.each([
    ['a focus', 'nobody', 'resolved', focus],
    ['a focus', 'the same person', 'rejected', focus],
    ['a message', 'nobody', 'resolved', message],
    ['a message', 'the same person', 'resolved', message],
  ] as const)(
    'waits for the read of %s that replaces its own: %s, %s',
    async (_name, who, result, replace) => {
      const tab = await openTab();
      const later = Promise.withResolvers<Response>();
      me = () => later.promise;
      const { signingOut, asked } = loseSignOut(tab);
      let ended: string | undefined;
      const done = signingOut.then(
        () => (ended = 'resolved'),
        () => (ended = 'rejected'),
      );
      await asked;
      replace(tab);
      await settled();
      expect(ended).toBeUndefined();
      later.resolve(who === 'nobody' ? nobody() : signedIn(A));
      await done;
      expect(ended).toBe(result);
      expect(shown(tab)).toMatchObject({ status: who === 'nobody' ? 'signed-out' : 'verified' });
    },
  );

  it('counts when it met the session of somebody else, whom a focus showed meanwhile', async () => {
    const messages = jest.spyOn(BroadcastChannel.prototype, 'postMessage');
    const tab = await openTab();
    fetched.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            me = nobody;
            reject(init.signal?.reason as Error);
          });
        }),
    );
    const signingOut = tab.session.signOut();
    me = () => signedIn(B);
    focus(tab);
    await signingOut;
    expect(shown(tab)).toEqual({ status: 'signed-out' });
    expect(tab.session.signOutWasAsked()).toBe(true);
    expect(messages.mock.calls).toEqual([['session changed']]);
  });

  it('is told to the other tabs, also when a message replaces its read of /me', async () => {
    const tab = await openTab();
    me = nobody;
    const { signingOut, asked } = loseSignOut(tab);
    await asked;
    message();
    const messages = jest.spyOn(BroadcastChannel.prototype, 'postMessage');
    await signingOut;
    await settled();
    expect(shown(tab)).toEqual({ status: 'signed-out' });
    expect(messages.mock.calls).toEqual([['session changed']]);
  });

  it.each<[string, (tab: Tab) => Promise<void>]>([
    [
      'a later read finds the same person',
      async (tab) => {
        fetched.mockRejectedValueOnce(new TypeError());
        await expect(tab.session.signOut()).rejects.toMatchObject({ status: null });
        focus(tab);
      },
    ],
    [
      'the server was not reached for a while',
      async (tab) => {
        me = () => Promise.reject(new TypeError());
        fetched.mockRejectedValueOnce(new TypeError());
        await expect(tab.session.signOut()).rejects.toMatchObject({ status: null });
        focus(tab);
        await settled();
        me = () => signedIn(A);
        focus(tab);
      },
    ],
    [
      'a message replaces its read of /me',
      async (tab) => {
        const { signingOut, asked } = loseSignOut(tab);
        await asked;
        message();
        await signingOut;
      },
    ],
  ])('that had not worked does not make a later 401 one: %s', async (_name, fail) => {
    const tab = await openTab();
    await fail(tab);
    await settled();
    expect(shown(tab)).toMatchObject({ status: 'verified', user: A });
    const messages = jest.spyOn(BroadcastChannel.prototype, 'postMessage');
    me = nobody;
    focus(tab);
    await settled();
    expect(shown(tab)).toEqual({ status: 'signed-out' });
    expect(tab.session.signOutWasAsked()).toBe(false);
    expect(messages).not.toHaveBeenCalled();
  });

  it('is not forgotten by a read of /me sent before a second sign-out', async () => {
    const tab = await openTab();
    fetched.mockRejectedValueOnce(new TypeError());
    await expect(tab.session.signOut()).rejects.toMatchObject({ status: null });
    const early = Promise.withResolvers<Response>();
    me = () => early.promise;
    focus(tab);
    const logout = Promise.withResolvers<Response>();
    fetched.mockImplementationOnce(() => logout.promise);
    const signingOut = tab.session.signOut();
    early.resolve(signedIn(A));
    await settled();
    me = () => Promise.reject(new TypeError());
    logout.reject(new TypeError());
    await expect(signingOut).rejects.toMatchObject({ status: null });

    const messages = jest.spyOn(BroadcastChannel.prototype, 'postMessage');
    me = nobody;
    focus(tab);
    await settled();
    expect(shown(tab)).toEqual({ status: 'signed-out' });
    expect(tab.session.signOutWasAsked()).toBe(true);
    expect(messages.mock.calls).toEqual([['session changed']]);
  });

  it.each(['before', 'while'])(
    'reads no /me beside a change of the session that starts %s it asks',
    async (when) => {
      const tab = await openTab();
      const { signingOut, asked } = loseSignOut(tab);
      if (when === 'while') await asked;
      requests = [];
      const change = Promise.withResolvers<typeof A>();
      const replaced = tab.session.replaceSession(() => change.promise);
      let ended = false;
      const rejected = expect(signingOut.finally(() => (ended = true))).rejects.toMatchObject({
        status: null,
      });
      await settled();
      expect(requests).toEqual([]);
      expect(ended).toBe(false);
      change.resolve(A);
      await replaced;
      await rejected;
      expect(shown(tab)).toMatchObject({ status: 'verified', user: A });
    },
  );
});

describe('whose session it is', () => {
  it('knows the person on the page', async () => {
    const tab = await openTab();
    const { id } = tab.generation.currentGeneration();
    expect(await tab.session.isSamePerson(A.id)).toBe(true);
    expect(tab.generation.currentGeneration().id).toBe(id);
  });

  it('changes to somebody else who signed in in another tab', async () => {
    const tab = await openTab();
    const old = tab.generation.currentGeneration();
    me = () => signedIn(B);
    expect(await tab.session.isSamePerson(A.id)).toBe(false);
    expect(old.signal.aborted).toBe(true);
    expect(shown(tab)).toMatchObject({ status: 'verified', user: B });
  });

  it('does not say yes when /me cannot be read', async () => {
    const tab = await openTab();
    me = () => new Response('Error', { status: 500 });
    await expect(tab.session.isSamePerson(A.id)).rejects.toMatchObject({ status: 500 });
    expect(shown(tab)).toMatchObject({ status: 'verified', user: A });
  });
});

describe('replacing the session', () => {
  const linked = account(1, { googleLinked: true });
  const focus = ({ window }: Tab) => window.dispatchEvent(new Event('focus'));

  /** A tab that is waiting for the answer to its change. */
  async function replacingTab() {
    const tab = await openTab();
    const answer = Promise.withResolvers<typeof linked>();
    const done = tab.session.replaceSession(() => answer.promise).catch((error: unknown) => error);
    requests = [];
    return { tab, answer, done };
  }

  it('reads /me beside it on no focus, and again after it', async () => {
    const { tab, answer, done } = await replacingTab();
    const { id } = tab.generation.currentGeneration();
    focus(tab);
    await settled();
    expect(requests).toEqual([]);
    answer.resolve(linked);
    expect(await done).toBeUndefined();
    expect(shown(tab)).toMatchObject({ status: 'verified', user: linked });
    expect(tab.generation.currentGeneration().id).toBe(id);
    focus(tab);
    await settled();
    expect(requests).toEqual(['GET /api/me']);
  });

  it('is not ended by a 401 to a read that started before it', async () => {
    const tab = await openTab();
    const late = Promise.withResolvers<Response>();
    me = () => late.promise;
    focus(tab);
    const answer = Promise.withResolvers<typeof linked>();
    const done = tab.session.replaceSession(() => answer.promise);
    late.resolve(refused(401, 'UNAUTHENTICATED'));
    await settled();
    expect(shown(tab)).toMatchObject({ status: 'verified', user: A });
    answer.resolve(linked);
    await done;
    expect(shown(tab)).toMatchObject({ user: linked });
  });

  it.each([
    ['linked', () => signedIn(linked), { status: 'verified', user: linked }],
    ['not linked', () => signedIn(A), { status: 'verified', user: A }],
    ['signed out', () => refused(401, 'UNAUTHENTICATED'), { status: 'signed-out' }],
    ['not known', () => Promise.reject(new TypeError()), { status: 'verified', user: A }],
  ])('reads what came of a failure before it rejects: %s', async (_name, then, expected) => {
    const { tab, answer, done } = await replacingTab();
    me = then;
    const failure = new Error('no answer');
    answer.reject(failure);
    expect(await done).toBe(failure);
    expect(requests).toEqual(['GET /api/me']);
    expect(shown(tab)).toMatchObject(expected);
    focus(tab);
    await settled();
    expect(requests).toHaveLength(2);
  });

  it('holds back nothing of the next account', async () => {
    const { tab, answer, done } = await replacingTab();
    const other = await openTab();
    me = () => signedIn(B);
    other.session.startSession(B);
    await settled();
    // The change of A is still under way, and the page has left A.
    expect(shown(tab)).toMatchObject({ status: 'verified', user: B });
    requests = [];
    focus(tab);
    await settled();
    expect(requests).toEqual(['GET /api/me']);
    answer.reject(new Error('cancelled'));
    await done;
    expect(requests).toEqual(['GET /api/me']);
    expect(shown(tab)).toMatchObject({ user: B });
  });

  it('brings back a tab that a read with the old session had signed out', async () => {
    const { answer, done } = await replacingTab();
    const other = await openTab();
    me = () => refused(401, 'UNAUTHENTICATED');
    focus(other);
    await settled();
    expect(shown(other)).toEqual({ status: 'signed-out' });
    me = () => signedIn(linked);
    answer.resolve(linked);
    await done;
    await settled();
    expect(shown(other)).toMatchObject({ status: 'verified', user: linked });
  });
});

describe('a sign-out while the session is being replaced', () => {
  const linked = account(1, { googleLinked: true });

  /** One browser: a cookie for all its tabs, and the sessions the API knows. */
  function browser() {
    let cookie = 'old';
    const valid = new Set(['old']);
    const answer = Promise.withResolvers<'linked' | 'refused' | 'lost' | 'unread' | '401'>();
    const answers = { logout: 0 };
    const untilAborted = (init?: RequestInit) =>
      new Promise<never>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason as Error);
        });
      });
    fetched.mockImplementation(async (url, init) => {
      const sent = cookie;
      requests.push(`${init?.method ?? ''} ${url as string}`);
      if (url === '/api/me/google-link') {
        const result = await Promise.race([answer.promise, untilAborted(init)]);
        if (result === '401') {
          valid.clear();
          return refused(401, 'UNAUTHENTICATED');
        }
        if (result === 'refused') return refused(409, 'GOOGLE_ACCOUNT_IN_USE');
        valid.delete('old');
        valid.add('new');
        if (result === 'lost') throw new TypeError();
        cookie = 'new';
        return result === 'linked' ? signedIn(linked) : new Response('Error', { status: 500 });
      }
      if (!valid.has(sent)) return refused(401, 'UNAUTHENTICATED');
      if (url !== '/api/auth/logout') return me();
      answers.logout += 1;
      valid.delete(sent);
      return new Response(null, { status: 204 });
    });
    return { answer, answers, signedIn: () => valid.has(cookie) };
  }

  async function linking() {
    const stub = browser();
    const [tab, other] = [await openTab(), await openTab()];
    const link = tab.session.replaceSession(() =>
      tab.client.request('POST', '/me/google-link', { schema: currentUserSchema }),
    );
    // The caller gets the failure; the sign-out must not make a second, unhandled one of it.
    const failed = link.then(
      () => false,
      () => true,
    );
    return { ...stub, tab, other, failed };
  }

  it.each([
    ['linked', 1, false],
    ['refused', 1, true],
    ['unread', 1, true],
    // The browser has the old cookie only, so there is no session left to end.
    ['lost', 0, true],
    ['401', 0, true],
  ] as const)('leaves no session in the browser: %s', async (result, logouts, fails) => {
    const { tab, other, answer, answers, failed, signedIn: still } = await linking();
    const signingOut = [tab.session.signOut(), tab.session.signOut()];
    await settled();
    expect(requests.filter((sent) => sent.includes('logout'))).toEqual([]);
    answer.resolve(result);
    await expect(Promise.all(signingOut)).resolves.toBeDefined();
    expect(await failed).toBe(fails);
    await settled();
    expect(answers.logout).toBe(logouts);
    expect(still()).toBe(false);
    expect([shown(tab), shown(other)]).toEqual([
      { status: 'signed-out' },
      { status: 'signed-out' },
    ]);
  });

  it('sends nothing when somebody else is signed in by then', async () => {
    const { tab, other, failed, signedIn: still } = await linking();
    const signingOut = tab.session.signOut();
    me = () => signedIn(B);
    other.session.startSession(B);
    await settled();
    await expect(signingOut).resolves.toBeUndefined();
    expect(await failed).toBe(true);
    expect(requests.filter((sent) => sent.includes('logout'))).toEqual([]);
    expect(still()).toBe(true);
    expect(shown(tab)).toMatchObject({ status: 'verified', user: B });
  });

  it('that was never sent does not make a later 401 one', async () => {
    const { tab, other, failed } = await linking();
    const signingOut = tab.session.signOut();
    // The other tab tells that the session changed, and the same person is still signed in.
    other.session.startSession(A);
    await signingOut;
    expect(await failed).toBe(true);
    await settled();
    expect(shown(tab)).toMatchObject({ status: 'verified', user: A });
    me = () => refused(401, 'UNAUTHENTICATED');
    await tab.session.refreshSession();
    expect(shown(tab)).toEqual({ status: 'signed-out' });
    expect(tab.session.signOutWasAsked()).toBe(false);
  });

  it('waits no longer once the change has ended', async () => {
    const { tab, answer, answers, failed } = await linking();
    answer.resolve('linked');
    await failed;
    await tab.session.signOut();
    expect(answers.logout).toBe(1);
  });
});
