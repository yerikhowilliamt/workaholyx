import { securityHeaders } from './security-headers';

const NONCE = 'ZmFrZS1ub25jZQ==';

describe('securityHeaders', () => {
  it('names every source a page may use, and nothing else', () => {
    expect(securityHeaders(NONCE, false)).toEqual({
      'Content-Security-Policy':
        "default-src 'self'; " +
        `script-src 'self' 'nonce-${NONCE}' 'strict-dynamic'; ` +
        `style-src 'self' 'nonce-${NONCE}'; ` +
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
        .replace(`style-src 'self' 'nonce-${NONCE}'`, "style-src 'self' 'unsafe-inline'"),
    });
  });
});
