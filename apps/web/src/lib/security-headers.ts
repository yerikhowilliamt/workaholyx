// The toast library adds its style sheet with a <style> element that carries no nonce: first an
// empty one, then the text. These are the SHA-256 of exactly those two contents, so nothing else
// is allowed. The unit test computes them again from the installed library.
const TOAST_STYLES = [
  "'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU='",
  "'sha256-StEaX+se6YS7pqjzrzMIA0KaX9zF/8zAhvQXZAe5epY='",
].join(' ');

/** The pages that hold Google's button: only they allow Google's sign-in origin. */
const GOOGLE_PAGES = ['/sign-in', '/register', '/settings/google'];

export function isGooglePage(pathname: string): boolean {
  return GOOGLE_PAGES.includes(pathname);
}

/**
 * The Google web client ID, read when a request arrives; without one there is no trace of Google.
 * On the server only: the browser gets it from the page.
 */
export function googleClientId(): string | undefined {
  const id = process.env.GOOGLE_CLIENT_ID?.trim();
  return id === '' ? undefined : id;
}

const GOOGLE = 'https://accounts.google.com/gsi/';

/**
 * The headers of every page answer. The policy is enforced, not report-only: a script runs only
 * with this request's nonce, or when a script that has it loads it ('strict-dynamic').
 *
 * `development` loosens two sources for the tools of `next dev`, which the production build does
 * not contain: React evaluates code for its error overlays, and Next.js adds styles without a
 * nonce. The styles need the nonce left out, because a browser ignores 'unsafe-inline' beside one.
 *
 * `google` is for a page with Google's button. `script-src` does not name Google, because the
 * browser ignores hosts beside 'strict-dynamic': our own code loads the script. Google's popup
 * answers through `window.opener`, which `same-origin` would take away.
 */
export function securityHeaders(
  nonce: string,
  { development, google }: { development: boolean; google: boolean },
): Record<string, string> {
  const policy = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${development ? " 'unsafe-eval'" : ''}`,
    // A hash beside 'unsafe-inline' would switch it off, so development has none.
    `style-src 'self' ${development ? "'unsafe-inline'" : `'nonce-${nonce}' ${TOAST_STYLES}`}${google ? ` ${GOOGLE}style` : ''}`,
    // Radix positions menus and tooltips with style attributes, which cannot carry a nonce.
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data: blob:",
    `connect-src 'self'${google ? ` ${GOOGLE}` : ''}`,
    ...(google ? [`frame-src ${GOOGLE}`] : []),
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
  return {
    'Content-Security-Policy': policy,
    'Cross-Origin-Opener-Policy': google ? 'same-origin-allow-popups' : 'same-origin',
    // Google's button may refuse a page that does not name its origin. Never the path: it can hold
    // `next`.
    'Referrer-Policy': google ? 'strict-origin' : 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  };
}
