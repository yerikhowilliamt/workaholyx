import { type Audience, destination, returnPath } from './return-path';

const ORIGIN = 'https://app.example';

describe('returnPath', () => {
  it.each([
    ['/', '/'],
    ['/settings', '/settings'],
    ['/boards/1?card=2&tab=a%20b', '/boards/1?card=2&tab=a%20b'],
    ['/a/../settings', '/settings'],
  ])('follows a path of this site: %j', (next, path) => {
    expect(returnPath(next, ORIGIN)).toBe(path);
  });

  it('leaves the fragment out, which can hold an emailed token', () => {
    expect(returnPath('/accept-invitation#token=fake', ORIGIN)).toBe('/accept-invitation');
  });

  it.each([
    [null],
    [''],
    ['settings'],
    ['https://evil.example'],
    ['https://app.example.evil.example/'],
    ['javascript:alert(1)'],
    [' javascript:alert(1)'],
    ['data:text/html,x'],
    ['//evil.example'],
    ['///evil.example'],
    // Names this site, but not by a path.
    ['//app.example/settings'],
    ['https://app.example/settings'],
    ['\\\\evil.example'],
    ['/\\evil.example'],
    ['/\\app.example/settings'],
    // The parser drops tabs and line breaks.
    ['/\t/evil.example'],
    ['/\t/evil.example/settings'],
    ['/\n/evil.example'],
    // The parser resolves the dots and leaves two slashes at the start.
    ['/..//evil.example'],
    ['/.//evil.example'],
    ['/a/..//evil.example'],
    ['/%2e%2e//evil.example'],
    ['%2F%2Fevil.example'],
    ['/%2F%2Fevil.example'],
    ['/%2fevil.example'],
    ['/%5Cevil.example'],
    // No URL at all.
    ['/\t/evil.example:99999'],
  ])('lands on the home page: %j', (next) => {
    expect(returnPath(next, ORIGIN)).toBe('/');
  });
});

describe('destination', () => {
  const from = (pathname: string, search = '') => ({ origin: ORIGIN, pathname, search });

  // The rows are the pages, the columns who opens them.
  it.each<[Audience, string, Record<Audience, string | null>]>([
    ['signed-out', '/sign-in', { 'signed-out': null, unverified: '/check-email', verified: '/' }],
    ['unverified', '/check-email', { 'signed-out': '/sign-in', unverified: null, verified: '/' }],
    [
      'verified',
      '/settings',
      { 'signed-out': '/sign-in?next=%2Fsettings', unverified: '/check-email', verified: null },
    ],
  ])('sends each person to their page from one that is for %s', (audience, page, expected) => {
    for (const status of ['signed-out', 'unverified', 'verified'] as const) {
      expect([status, destination(status, audience, from(page))]).toEqual([
        status,
        expected[status],
      ]);
    }
  });

  it('does not name the page after a sign-out the person asked for', () => {
    const page = from('/settings', '?tab=1');
    expect(destination('signed-out', 'verified', page, true)).toBe('/sign-in');
    expect(destination('signed-out', 'verified', page, false)).toBe(
      '/sign-in?next=%2Fsettings%3Ftab%3D1',
    );
    // It says how the last session ended, and nothing about the one that started since.
    expect(destination('verified', 'signed-out', from('/sign-in', '?next=/settings'), true)).toBe(
      '/settings',
    );
  });

  it('comes back to the page and its query after the sign-in', () => {
    const asked = from('/boards/1', '?card=2&next=/x');
    const signIn = destination('signed-out', 'verified', asked) ?? '';
    const { pathname, search } = new URL(signIn, ORIGIN);
    expect(pathname).toBe('/sign-in');
    expect(destination('verified', 'signed-out', from(pathname, search))).toBe(
      '/boards/1?card=2&next=/x',
    );
  });

  // Each names the sign-in page itself, which the person must not stay on.
  it.each([
    ['/sign-in'],
    ['/sign-in/'],
    ['/./sign-in'],
    ['/sign-in?next=%2Fsign-in'],
    ['/register?next=%2Fsign-in'],
  ])('ends on the home page after a sign-in that asks for %j', (next) => {
    let path = `/sign-in?next=${encodeURIComponent(next)}`;
    for (let step = 0; step < 4 && path !== '/'; step += 1) {
      const { pathname, search } = new URL(path, ORIGIN);
      path = destination('verified', 'signed-out', from(pathname, search)) ?? 'stays';
    }
    expect(path).toBe('/');
  });

  it('checks the path it comes back to', () => {
    const search = `?next=${encodeURIComponent('//evil.example')}`;
    expect(destination('verified', 'signed-out', from('/sign-in', search))).toBe('/');
  });
});
