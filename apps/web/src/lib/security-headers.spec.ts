import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { securityHeaders } from './security-headers';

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
    expect(securityHeaders(NONCE, false)).toEqual({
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
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    });
  });

  it('loosens only eval and inline styles in development', () => {
    const production = securityHeaders(NONCE, false);
    const development = securityHeaders(NONCE, true);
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
});
