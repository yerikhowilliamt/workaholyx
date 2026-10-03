// The CSRF token (B1.9, System Design §8.1 "protect state-changing requests
// against CSRF"). Derived, never stored, so the session table needs no column
// (ERD §2.1 unchanged):
//
//   csrfToken = base64url(HMAC-SHA256(K[v], "CSRF" ‖ sessionId))
//
// K[v] is the emailed-token key set of System Design §6.2 (D-21). The purpose
// label "CSRF" is not one of the emailed purposes (EMAIL_VERIFICATION,
// PASSWORD_RESET, GOOGLE_LINK), and none of them is a prefix of another or of
// "CSRF", so for any row ID the HMAC input differs from every emailed token's
// input: a CSRF token can never equal an emailed token. The session ID is used
// because the session secret is never stored; the token is useless without the
// session cookie, which only the browser holding the session sends.
//
// A token derived with any key version still in the key set is accepted, so a
// key rotation does not break a page that loaded its token before it; login
// and GET /me return the token for the current version.
import { createHmac, timingSafeEqual } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';

import { ENVIRONMENT } from '../config/config.module.js';
import type { AuthTokenKeySet, Environment } from '../config/environment.js';

export const CSRF_PURPOSE = 'CSRF';

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Unpadded base64url of 32 bytes. */
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;

export function deriveCsrfToken(
  keys: AuthTokenKeySet,
  keyVersion: number,
  sessionId: string,
): string {
  const key = keys.keys.get(keyVersion);
  if (key === undefined) throw new Error(`No token key for version ${String(keyVersion)}`);
  if (!CANONICAL_UUID.test(sessionId)) {
    throw new TypeError('sessionId must be a lowercase canonical UUID');
  }
  return createHmac('sha256', key)
    .update(`${CSRF_PURPOSE}${sessionId}`, 'utf8')
    .digest('base64url');
}

/** Whether `presented` is the CSRF token of `sessionId` under any configured key version. */
export function csrfTokenMatches(
  keys: AuthTokenKeySet,
  sessionId: string,
  presented: unknown,
): boolean {
  if (typeof presented !== 'string' || !TOKEN_FORMAT.test(presented)) return false;
  const given = Buffer.from(presented, 'utf8');
  let matched = false;
  // Every version is compared, so the time taken does not depend on which matched.
  for (const version of keys.keys.keys()) {
    const expected = Buffer.from(deriveCsrfToken(keys, version, sessionId), 'utf8');
    if (timingSafeEqual(expected, given)) matched = true;
  }
  return matched;
}

/** The CSRF token bound to this process's key set. */
@Injectable()
export class CsrfTokens {
  constructor(@Inject(ENVIRONMENT) private readonly environment: Environment) {}

  /** The token a client sends back in the `X-CSRF-Token` header for `sessionId`. */
  tokenFor(sessionId: string): string {
    const keys = this.environment.authTokenKeys;
    return deriveCsrfToken(keys, keys.currentVersion, sessionId);
  }

  matches(sessionId: string, presented: unknown): boolean {
    return csrfTokenMatches(this.environment.authTokenKeys, sessionId, presented);
  }
}
