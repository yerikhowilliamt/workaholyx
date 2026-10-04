// Seed-free factories for the identity tables (ERD §2.1). Each call inserts
// one row with unique defaults and returns it; a test passes only the fields
// it cares about. Values are fake: the default password hash is not a hash,
// and default verifiers are random bytes that no token derives to.
import { randomBytes } from 'node:crypto';

import type { AuthTokenPurpose, Prisma } from '../../generated/prisma/client.js';
import type { PrismaClient } from '../../database/prisma-client.js';
import { uuidv7 } from '../../database/uuidv7.js';

/** A client or a transaction client. */
export type FactoryDb = PrismaClient | Prisma.TransactionClient;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function later(ms: number): Date {
  return new Date(Date.now() + ms);
}

export interface UserOverrides {
  id?: string;
  email?: string;
  name?: string;
  emailVerifiedAt?: Date | null;
}

export function createUser(db: FactoryDb, overrides: UserOverrides = {}) {
  const id = overrides.id ?? uuidv7();
  return db.user.create({
    data: {
      id,
      email: overrides.email ?? `user-${id}@example.test`,
      name: overrides.name ?? 'Test User',
      emailVerifiedAt: overrides.emailVerifiedAt ?? null,
    },
  });
}

export interface PasswordCredentialOverrides {
  userId: string;
  passwordHash?: string;
  requiresReset?: boolean;
}

export function createPasswordCredential(db: FactoryDb, overrides: PasswordCredentialOverrides) {
  return db.passwordCredential.create({
    data: {
      userId: overrides.userId,
      passwordHash: overrides.passwordHash ?? 'fake-password-hash-not-argon2',
      requiresReset: overrides.requiresReset ?? false,
    },
  });
}

export interface SessionOverrides {
  userId: string;
  id?: string;
  tokenVerifier?: Uint8Array<ArrayBuffer>;
  expiresAt?: Date;
  lastSeenAt?: Date;
  revokedAt?: Date | null;
}

export function createSession(db: FactoryDb, overrides: SessionOverrides) {
  return db.session.create({
    data: {
      id: overrides.id ?? uuidv7(),
      userId: overrides.userId,
      tokenVerifier: overrides.tokenVerifier ?? randomVerifier(),
      expiresAt: overrides.expiresAt ?? later(30 * DAY_MS),
      lastSeenAt: overrides.lastSeenAt ?? new Date(),
      revokedAt: overrides.revokedAt ?? null,
    },
  });
}

export interface AuthTokenOverrides {
  userId: string;
  id?: string;
  purpose?: AuthTokenPurpose;
  tokenVerifier?: Uint8Array<ArrayBuffer>;
  tokenKeyVersion?: number;
  expiresAt?: Date;
  consumedAt?: Date | null;
}

export function createAuthToken(db: FactoryDb, overrides: AuthTokenOverrides) {
  return db.authToken.create({
    data: {
      id: overrides.id ?? uuidv7(),
      userId: overrides.userId,
      purpose: overrides.purpose ?? 'EMAIL_VERIFICATION',
      tokenVerifier: overrides.tokenVerifier ?? randomVerifier(),
      tokenKeyVersion: overrides.tokenKeyVersion ?? 1,
      expiresAt: overrides.expiresAt ?? later(HOUR_MS),
      consumedAt: overrides.consumedAt ?? null,
    },
  });
}

/** 32 random bytes, the size of a SHA-256 verifier. */
export function randomVerifier(): Uint8Array<ArrayBuffer> {
  return new Uint8Array(randomBytes(32));
}

export interface GoogleIdentityOverrides {
  userId: string;
  id?: string;
  providerSubject?: string;
  emailAtLink?: string | null;
}

export function createGoogleIdentity(db: FactoryDb, overrides: GoogleIdentityOverrides) {
  return db.googleIdentity.create({
    data: {
      id: overrides.id ?? uuidv7(),
      userId: overrides.userId,
      providerSubject: overrides.providerSubject ?? `fake-google-subject-${uuidv7()}`,
      emailAtLink: overrides.emailAtLink ?? null,
    },
  });
}
