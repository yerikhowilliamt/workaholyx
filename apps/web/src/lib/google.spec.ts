// When a page is loaded again for Google's button. The button itself is tested in test/browser.

/** A document loaded at `path`, with its own copy of the modules; `null`: it was not remembered. */
async function documentAt(path: string | null) {
  jest.resetModules();
  const google = await import('./google');
  const { nextGeneration } = await import('./session/generation');
  if (path !== null) {
    const secret = (): never => {
      throw new Error('Only the path may be read: the rest can hold an emailed token.');
    };
    const location = { pathname: path };
    for (const name of ['href', 'search', 'hash', 'toString']) {
      Object.defineProperty(location, name, { get: secret });
    }
    Object.assign(globalThis, { window: { location } });
    google.rememberLoadedPage();
    Reflect.deleteProperty(globalThis, 'window');
  }
  return { ...google, nextGeneration };
}

describe('loading a page again', () => {
  it.each([
    ['another page', '/', true],
    ['a page of an emailed link', '/reset-password', true],
    ['a page of Google', '/register', false],
    ['this page', '/sign-in', false],
    // Loading them again gives the same path, so it would never end.
    ['this page, written in another way', '/%73ign-in', false],
    ['a page we do not know', null, false],
  ])('a document loaded as %s', async (_name, loaded, expected) => {
    const { shouldReload } = await documentAt(loaded);
    expect(shouldReload(loaded === '/%73ign-in' ? loaded : '/sign-in')).toBe(expected);
  });

  it('is never done again for the document that follows', async () => {
    const first = await documentAt('/');
    expect(first.shouldReload('/sign-in')).toBe(true);
    const second = await documentAt('/sign-in');
    expect([second.shouldReload('/sign-in'), second.documentFits()]).toEqual([false, true]);
  });

  it('is not done once the document has shown an account', async () => {
    const { shouldReload, nextGeneration, documentFits } = await documentAt('/');
    nextGeneration();
    expect([shouldReload('/sign-in'), documentFits()]).toEqual([false, false]);
  });
});

describe('leaving the document of Google', () => {
  it.each([
    ['/sign-in', true, '/', true],
    ['/settings/google', true, '/settings', true],
    ['/sign-in', true, '/settings/google', false],
    ['/', true, '/settings', false],
    ['/sign-in', false, '/', false],
    [null, true, '/', false],
  ])('loaded as %s, client ID %s, on the way to %s: %s', async (loaded, seen, to, expected) => {
    const { mustLeaveDocument, rememberClientId } = await documentAt(loaded);
    if (seen) rememberClientId();
    expect(mustLeaveDocument(to)).toBe(expected);
  });
});
