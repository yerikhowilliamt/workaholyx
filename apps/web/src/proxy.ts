import { randomBytes } from 'node:crypto';
import { type NextRequest, NextResponse } from 'next/server';
import { googleClientId, isGooglePage, securityHeaders } from './lib/security-headers';

/**
 * Gives every page answer its security headers with a fresh nonce. Next.js reads the nonce from
 * the policy on the request and puts it on its own scripts, which works only for a page rendered
 * per request (see the root layout).
 */
export function proxy(request: NextRequest): NextResponse {
  const nonce = randomBytes(16).toString('base64');
  const headers = securityHeaders(nonce, {
    development: process.env.NODE_ENV === 'development',
    google: googleClientId() !== undefined && isGooglePage(request.nextUrl.pathname),
  });

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('Content-Security-Policy', headers['Content-Security-Policy'] ?? '');
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
  return response;
}

export const config = {
  // Not /api: the API's answers keep their own headers, a file download its stricter policy.
  matcher: '/((?!api/|_next/static/|_next/image$).*)',
};
