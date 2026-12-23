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
    `style-src 'self' ${development ? "'unsafe-inline'" : `'nonce-${nonce}'`}`,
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
