// Emailed-token derivation (System Design §6.2 "Emailed token derivation",
// D-21, §4.7, §8.1):
//   token    = base64url(HMAC-SHA256(K[v], purpose ‖ rowId))
//   verifier = SHA-256(token)
// The raw token is never stored: the row keeps the verifier and the key
// version, and the worker re-derives the same token from the row, so a retried
// email carries a byte-identical link. `‖` is the concatenation of the purpose
// name and the canonical (lowercase) row UUID as UTF-8; both have a fixed form,
// so the concatenation is unambiguous. base64url is unpadded (43 characters).
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';

import { ENVIRONMENT } from '../config/config.module.js';
import type { AuthTokenKeySet, Environment } from '../config/environment.js';
import type { AuthTokenPurpose } from '../generated/prisma/client.js';

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The row's key version is not in the configured key set (rotated out too early). */
export class UnknownTokenKeyVersionError extends Error {
  override readonly name = 'UnknownTokenKeyVersionError';
}

export function deriveTokenWith(
  keys: AuthTokenKeySet,
  keyVersion: number,
  purpose: AuthTokenPurpose,
  rowId: string,
): string {
  const key = keys.keys.get(keyVersion);
  if (key === undefined) {
    throw new UnknownTokenKeyVersionError(`No token key for version ${String(keyVersion)}`);
  }
  if (!CANONICAL_UUID.test(rowId)) {
    throw new TypeError('rowId must be a lowercase canonical UUID');
  }
  return createHmac('sha256', key).update(`${purpose}${rowId}`, 'utf8').digest('base64url');
}

/** The value stored in `token_verifier`: SHA-256 of the token's UTF-8 bytes. */
export function verifierOf(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/** Compares two verifiers in constant time; different lengths are unequal, not an error. */
export function verifiersEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Derivation bound to the key set of this process's environment. */
@Injectable()
export class TokenDerivation {
  constructor(@Inject(ENVIRONMENT) private readonly environment: Environment) {}

  /** The key version a new token row stores. */
  get currentKeyVersion(): number {
    return this.environment.authTokenKeys.currentVersion;
  }

  deriveToken(keyVersion: number, purpose: AuthTokenPurpose, rowId: string): string {
    return deriveTokenWith(this.environment.authTokenKeys, keyVersion, purpose, rowId);
  }
}
