// The session cookie (System Design §8.1, B1.8). Chosen settings, reported in
// the B1.6–B1.8 handoff:
// - name `__Host-workaholyx_session`: the `__Host-` prefix makes browsers accept
//   it only with `Secure`, `Path=/` and no `Domain`, so a sibling subdomain
//   cannot set or shadow it;
// - `Secure` always (browsers treat http://localhost as a secure context);
// - `HttpOnly`: scripts never read the secret;
// - `SameSite=Lax`: the deployment is same-origin and Google sign-in posts an
//   ID token instead of redirecting back, so no cross-site request needs the
//   cookie; Lax still sends it on a top-level GET navigation (a link from an
//   email or a chat), which changes no state. CSRF protection is B1.9;
// - `Max-Age` equal to the absolute session expiry (§6.2, 30 days); the server
//   enforces both expiries regardless of the cookie.
// Express's own `res.cookie`/`res.clearCookie` write the header; the request
// header is parsed here, so no cookie-parsing package is needed.
import { createHash, randomBytes } from 'node:crypto';

export const SESSION_COOKIE_NAME = '__Host-workaholyx_session';

/** 256-bit session secret. */
const SECRET_BYTES = 32;
/** Unpadded base64url of 32 bytes. */
const SECRET_FORMAT = /^[A-Za-z0-9_-]{43}$/;

export interface SessionCookieOptions {
  readonly httpOnly: true;
  readonly secure: true;
  readonly sameSite: 'lax';
  readonly path: '/';
  readonly maxAge?: number;
}

/** The parts of the Express response used for the cookie (the API has no Express type package). */
export interface CookieResponse {
  cookie(name: string, value: string, options: SessionCookieOptions): unknown;
  clearCookie(name: string, options: SessionCookieOptions): unknown;
  setHeader(name: string, value: string): unknown;
}

const BASE_OPTIONS = { httpOnly: true, secure: true, sameSite: 'lax', path: '/' } as const;

export function setSessionCookie(response: CookieResponse, secret: string, maxAgeMs: number): void {
  response.cookie(SESSION_COOKIE_NAME, secret, { ...BASE_OPTIONS, maxAge: maxAgeMs });
}

export function clearSessionCookie(response: CookieResponse): void {
  response.clearCookie(SESSION_COOKIE_NAME, BASE_OPTIONS);
}

/** A fresh secret for the cookie, as unpadded base64url. */
export function newSessionSecret(): string {
  return randomBytes(SECRET_BYTES).toString('base64url');
}

/**
 * The value `sessions.token_verifier` stores: SHA-256 of the 32 secret bytes.
 * `undefined` for anything that is not a well-formed secret.
 */
export function sessionVerifierOf(secret: string | undefined): Buffer | undefined {
  if (secret === undefined || !SECRET_FORMAT.test(secret)) return undefined;
  const bytes = Buffer.from(secret, 'base64url');
  if (bytes.length !== SECRET_BYTES) return undefined;
  return createHash('sha256').update(bytes).digest();
}

/**
 * The session cookie's value from a `Cookie` request header. `undefined` when
 * the cookie is absent or appears more than once (ambiguous: neither is used).
 */
export function readSessionCookie(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  let found: string | undefined;
  for (const pair of header.split(';')) {
    const separator = pair.indexOf('=');
    if (separator === -1) continue;
    if (pair.slice(0, separator).trim() !== SESSION_COOKIE_NAME) continue;
    if (found !== undefined) return undefined;
    found = pair.slice(separator + 1).trim();
  }
  return found;
}
