// The toast library adds its style sheet with a <style> element that carries no nonce: first an
// empty one, then the text. These are the SHA-256 of exactly those two contents, so nothing else
// is allowed. The unit test computes them again from the installed library.
const TOAST_STYLES = [
  "'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU='",
  "'sha256-StEaX+se6YS7pqjzrzMIA0KaX9zF/8zAhvQXZAe5epY='",
].join(' ');

/**
 * The headers of every page answer. The policy is enforced, not report-only: a script runs only
 * with this request's nonce, or when a script that has it loads it ('strict-dynamic').
 *
 * `development` loosens two sources for the tools of `next dev`, which the production build does
 * not contain: React evaluates code for its error overlays, and Next.js adds styles without a
 * nonce. The styles need the nonce left out, because a browser ignores 'unsafe-inline' beside one.
 */
export function securityHeaders(nonce: string, development: boolean): Record<string, string> {
  const policy = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${development ? " 'unsafe-eval'" : ''}`,
    // A hash beside 'unsafe-inline' would switch it off, so development has none.
    `style-src 'self' ${development ? "'unsafe-inline'" : `'nonce-${nonce}' ${TOAST_STYLES}`}`,
    // Radix positions menus and tooltips with style attributes, which cannot carry a nonce.
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
  return {
    'Content-Security-Policy': policy,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  };
}
