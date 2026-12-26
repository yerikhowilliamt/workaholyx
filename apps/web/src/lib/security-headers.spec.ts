import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { googleClientId, isGooglePage, securityHeaders } from './security-headers';

const NONCE = 'ZmFrZS1ub25jZQ==';

const sha256 = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;

/** The style sheet the installed toast library adds, taken from the file the browser gets. */
function toastSheet(): string {
  const source = readFileSync(require.resolve('sonner').replace(/index\.js$/, 'index.mjs'), 'utf8');
  const literal = /__insertCSS\(("(?:[^"\\]|\\.)*")\)/.exec(source)?.[1];
  return JSON.parse(literal ?? '""') as string;
}

// The library adds an empty <style> first, then writes the sheet into it.
const TOAST_STYLES = `${sha256('')} ${sha256(toastSheet())}`;

describe('securityHeaders', () => {
  it('names every source a page may use, and nothing else', () => {
    expect(securityHeaders(NONCE, { development: false, google: false })).toEqual({
      'Content-Security-Policy':
        "default-src 'self'; " +
        `script-src 'self' 'nonce-${NONCE}' 'strict-dynamic'; ` +
        `style-src 'self' 'nonce-${NONCE}' ${TOAST_STYLES}; ` +
        "style-src-attr 'unsafe-inline'; " +
        "img-src 'self' data: blob:; " +
        "connect-src 'self'; " +
        "object-src 'none'; " +
        "base-uri 'none'; " +
        "form-action 'self'; " +
        "frame-ancestors 'none'",
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    });
  });

  it('loosens only eval and inline styles in development', () => {
    const production = securityHeaders(NONCE, { development: false, google: false });
    const development = securityHeaders(NONCE, { development: true, google: false });
    expect(development).toEqual({
      ...production,
      'Content-Security-Policy': production['Content-Security-Policy']
        ?.replace("'strict-dynamic'", "'strict-dynamic' 'unsafe-eval'")
        .replace(
          `style-src 'self' 'nonce-${NONCE}' ${TOAST_STYLES}`,
          "style-src 'self' 'unsafe-inline'",
        ),
    });
  });

  it('adds the sign-in origin of Google, names our own to it, and nothing else', () => {
    const strict = securityHeaders(NONCE, { development: false, google: false });
    expect(securityHeaders(NONCE, { development: false, google: true })).toEqual({
      ...strict,
      'Content-Security-Policy': strict['Content-Security-Policy']
        ?.replace(TOAST_STYLES, `${TOAST_STYLES} https://accounts.google.com/gsi/style`)
        .replace(
          "connect-src 'self'",
          "connect-src 'self' https://accounts.google.com/gsi/; frame-src https://accounts.google.com/gsi/",
        ),
      'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
      'Referrer-Policy': 'strict-origin',
    });
  });

  it('knows the pages of Google by their whole path', () => {
    const paths = [
      '/sign-in',
      '/register',
      '/',
      '/settings',
      '/sign-in/',
      '/sign-in/more',
      '/x/register',
      '/settings/google',
    ];
    expect(paths.filter(isGooglePage)).toEqual(['/sign-in', '/register', '/settings/google']);
  });
});

describe('googleClientId', () => {
  const before = process.env.GOOGLE_CLIENT_ID;
  afterEach(() => {
    if (before === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = before;
  });

  it.each([
    [undefined, undefined],
    ['', undefined],
    ['  ', undefined],
    [' fake-id ', 'fake-id'],
  ])('reads %j as %j', (value, id) => {
    if (value === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = value;
    expect(googleClientId()).toBe(id);
  });
});
