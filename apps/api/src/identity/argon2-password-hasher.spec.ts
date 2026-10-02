import 'reflect-metadata';

import { describe, expect, it } from '@jest/globals';
import { Test } from '@nestjs/testing';
import { argon2id, hash as argon2Hash } from 'argon2';

import { ConfigModule, ENVIRONMENT, TUNING_VALUES } from '../config/config.module.js';
import { TUNING_VALUES_V1, type TuningValues } from '../config/tuning-values.js';
import { testEnvironment } from '../testing/environment.js';
import { Argon2PasswordHasher, parseArgon2idHash } from './argon2-password-hasher.js';
import { IdentityModule } from './identity.module.js';
import { PasswordHasher } from './password-hasher.js';

// Obviously fake test passwords.
const PASSWORD = 'correct horse battery staple';
const OTHER_PASSWORD = 'correct horse battery stapler';

function withHashing(changes: Partial<TuningValues['passwordHashing']>): TuningValues {
  return {
    ...TUNING_VALUES_V1,
    passwordHashing: { ...TUNING_VALUES_V1.passwordHashing, ...changes },
  };
}

const hasher = new Argon2PasswordHasher(TUNING_VALUES_V1);

/** Re-encodes the package's own `m,p,t` output in the reference `m,t,p` order. */
function canonical(packageEncoded: string): string {
  return packageEncoded.replace(/m=(\d+),p=(\d+),t=(\d+)/, 'm=$1,t=$3,p=$2');
}

describe('Argon2PasswordHasher (System Design §8.1, ERD §2.1)', () => {
  it('verifies the right password and rejects a wrong one', async () => {
    const encoded = await hasher.hash(PASSWORD);
    await expect(hasher.verify(PASSWORD, encoded)).resolves.toBe(true);
    await expect(hasher.verify(OTHER_PASSWORD, encoded)).resolves.toBe(false);
    await expect(hasher.verify('', encoded)).resolves.toBe(false);
  });

  it('gives two different hashes for one password, and both verify', async () => {
    const first = await hasher.hash(PASSWORD);
    const second = await hasher.hash(PASSWORD);
    expect(first).not.toBe(second);
    // The salts differ, not only the hashes.
    expect(first.split('$')[4]).not.toBe(second.split('$')[4]);
    await expect(hasher.verify(PASSWORD, first)).resolves.toBe(true);
    await expect(hasher.verify(PASSWORD, second)).resolves.toBe(true);
  });

  it('stores Argon2id with its parameters in the reference PHC order', async () => {
    const { memoryKiB, timeCost, parallelism } = TUNING_VALUES_V1.passwordHashing;
    const encoded = await hasher.hash(PASSWORD);
    expect(encoded).toMatch(
      new RegExp(
        `^\\$argon2id\\$v=19\\$m=${String(memoryKiB)},t=${String(timeCost)},p=${String(parallelism)}` +
          '\\$[A-Za-z0-9+/]{22}\\$[A-Za-z0-9+/]{43}$',
      ),
    );
  });

  it('produces exactly the bytes the argon2 package computes for the same salt', async () => {
    const { memoryKiB, timeCost, parallelism } = TUNING_VALUES_V1.passwordHashing;
    const encoded = await hasher.hash(PASSWORD);
    const salt = Buffer.from(encoded.split('$')[4] ?? '', 'base64');
    const reference = await argon2Hash(PASSWORD, {
      type: argon2id,
      memoryCost: memoryKiB,
      timeCost,
      parallelism,
      hashLength: 32,
      salt,
    });
    expect(canonical(reference)).toBe(encoded);
  });

  it('needsRehash is false for the current parameters and true for weaker ones', async () => {
    const current = await hasher.hash(PASSWORD);
    expect(hasher.needsRehash(current)).toBe(false);

    const { memoryKiB, timeCost } = TUNING_VALUES_V1.passwordHashing;
    const lessMemory = await new Argon2PasswordHasher(
      withHashing({ memoryKiB: memoryKiB / 2 }),
    ).hash(PASSWORD);
    const fewerPasses = await new Argon2PasswordHasher(
      withHashing({ timeCost: timeCost - 1 }),
    ).hash(PASSWORD);
    const shorterHash = await new Argon2PasswordHasher(withHashing({ hashLengthBytes: 16 })).hash(
      PASSWORD,
    );
    for (const weaker of [lessMemory, fewerPasses, shorterHash]) {
      expect(hasher.needsRehash(weaker)).toBe(true);
      // Still a valid hash of the password until it is replaced.
      await expect(hasher.verify(PASSWORD, weaker)).resolves.toBe(true);
    }
  });

  it('needsRehash is true for a hash with different (stronger) parameters too', async () => {
    const stronger = await new Argon2PasswordHasher(
      withHashing({ timeCost: TUNING_VALUES_V1.passwordHashing.timeCost + 1 }),
    ).hash(PASSWORD);
    expect(hasher.needsRehash(stronger)).toBe(true);
  });

  describe('a malformed or foreign hash is false, never an exception', () => {
    const MALFORMED: readonly [string, string][] = [
      ['empty', ''],
      ['plain text', 'not-a-hash'],
      ['only the prefix', '$argon2id$'],
      ['missing hash part', '$argon2id$v=19$m=19456,t=3,p=1$c29tZXNhbHRzb21lc2FsdA'],
      [
        'truncated hash part',
        '$argon2id$v=19$m=19456,t=3,p=1$c29tZXNhbHRzb21lc2FsdA$aGFzaGhhc2hoYXNoaGFzaA$',
      ],
      ['bcrypt', '$2b$12$abcdefghijklmnopqrstuuJ0E7cCVkZbGsWlKpq8n0kq0Lq8Q9VnW'],
      ['zero memory', '$argon2id$v=19$m=0,t=3,p=1$c29tZXNhbHRzb21lc2FsdA$aGFzaGhhc2hoYXNoaGFzaA'],
      [
        'impossible base64 length',
        '$argon2id$v=19$m=19456,t=3,p=1$c29tZXNhbHRzb21lc2FsdAB$aGFzaGhhc2hoYXNoaGFzaA',
      ],
      [
        'trailing newline',
        '$argon2id$v=19$m=19456,t=3,p=1$c29tZXNhbHRzb21lc2FsdA$aGFzaGhhc2hoYXNoaGFzaA\n',
      ],
      [
        'memory below 8 KiB per lane (libargon2 refuses it)',
        '$argon2id$v=19$m=4,t=1,p=1$c29tZXNhbHRzb21lc2FsdA$aGFzaGhhc2hoYXNoaGFzaA',
      ],
    ];

    it.each(MALFORMED)('%s', async (_name, encoded) => {
      await expect(hasher.verify(PASSWORD, encoded)).resolves.toBe(false);
      expect(() => hasher.needsRehash(encoded)).not.toThrow();
      expect(hasher.needsRehash(encoded)).toBe(true);
    });

    it('a real argon2i, argon2d, version 0x10 or package-order (m,p,t) hash of the right password', async () => {
      const options = { memoryCost: 1024, timeCost: 1, parallelism: 1 };
      const foreign = [
        canonical(await argon2Hash(PASSWORD, { ...options, type: 1 })), // argon2i
        canonical(await argon2Hash(PASSWORD, { ...options, type: 0 })), // argon2d
        canonical(await argon2Hash(PASSWORD, { ...options, type: argon2id, version: 0x10 })),
        await argon2Hash(PASSWORD, { ...options, type: argon2id }), // m,p,t order
      ];
      // Control: the same password and parameters in the accepted form verify.
      const accepted = canonical(await argon2Hash(PASSWORD, { ...options, type: argon2id }));
      await expect(hasher.verify(PASSWORD, accepted)).resolves.toBe(true);
      for (const encoded of foreign) {
        await expect(hasher.verify(PASSWORD, encoded)).resolves.toBe(false);
        expect(hasher.needsRehash(encoded)).toBe(true);
      }
    });
  });

  it('refuses a stored hash above the verify ceiling without computing it', async () => {
    // Real hashes of the right password; the default ceiling accepts them.
    const big = canonical(
      await argon2Hash(PASSWORD, { type: argon2id, memoryCost: 2048, timeCost: 2, parallelism: 2 }),
    );
    await expect(hasher.verify(PASSWORD, big)).resolves.toBe(true);

    for (const verifyCeiling of [
      { memoryKiB: 1024, timeCost: 10, parallelism: 4 },
      { memoryKiB: 262144, timeCost: 1, parallelism: 4 },
      { memoryKiB: 262144, timeCost: 10, parallelism: 1 },
    ]) {
      const strict = new Argon2PasswordHasher(withHashing({ verifyCeiling }));
      await expect(strict.verify(PASSWORD, big)).resolves.toBe(false);
    }
  });

  it('normalizes passwords with NFKC before hashing and verifying', async () => {
    const encoded = await hasher.hash('Ｐａｓｓｗｏｒｄ ｃａｆｅ\u0301 ① long enough');
    await expect(hasher.verify('Password café 1 long enough', encoded)).resolves.toBe(true);
  });

  it('refuses a password with an unpaired surrogate instead of hashing U+FFFD', async () => {
    const lone = `${PASSWORD}\uD800`;
    await expect(hasher.hash(lone)).rejects.toThrow(TypeError);
    const replaced = await hasher.hash(`${PASSWORD}\uFFFD`);
    await expect(hasher.verify(lone, replaced)).resolves.toBe(false);
  });

  it('parses only the canonical form', () => {
    expect(
      parseArgon2idHash(
        '$argon2id$v=19$m=19456,t=3,p=1$c29tZXNhbHRzb21lc2FsdA$aGFzaGhhc2hoYXNoaGFzaA',
      ),
    ).toEqual({ memoryKiB: 19456, timeCost: 3, parallelism: 1, saltBytes: 16, hashBytes: 16 });
    expect(
      parseArgon2idHash(
        '$argon2id$v=19$m=19456,p=1,t=3$c29tZXNhbHRzb21lc2FsdA$aGFzaGhhc2hoYXNoaGFzaA',
      ),
    ).toBeNull();
  });
});

describe('the configured parameter set (B1.5)', () => {
  // OWASP Password Storage Cheat Sheet, Argon2id minimums ("equal security"), p=1.
  const OWASP_FLOOR: readonly { memoryKiB: number; timeCost: number }[] = [
    { memoryKiB: 47104, timeCost: 1 },
    { memoryKiB: 19456, timeCost: 2 },
    { memoryKiB: 12288, timeCost: 3 },
    { memoryKiB: 9216, timeCost: 4 },
    { memoryKiB: 7168, timeCost: 5 },
  ];

  it('is at or above an OWASP minimum row', () => {
    const { memoryKiB, timeCost, parallelism, hashLengthBytes, saltLengthBytes } =
      TUNING_VALUES_V1.passwordHashing;
    expect(OWASP_FLOOR.some((row) => memoryKiB >= row.memoryKiB && timeCost >= row.timeCost)).toBe(
      true,
    );
    expect(parallelism).toBeGreaterThanOrEqual(1);
    expect(hashLengthBytes).toBeGreaterThanOrEqual(32);
    expect(saltLengthBytes).toBeGreaterThanOrEqual(16);
  });

  it('fits under its own verify ceiling, so a fresh hash always verifies', () => {
    const { memoryKiB, timeCost, parallelism, verifyCeiling } = TUNING_VALUES_V1.passwordHashing;
    expect(memoryKiB).toBeLessThanOrEqual(verifyCeiling.memoryKiB);
    expect(timeCost).toBeLessThanOrEqual(verifyCeiling.timeCost);
    expect(parallelism).toBeLessThanOrEqual(verifyCeiling.parallelism);
  });

  it('keeps the password bounds proposed for B1.6 (at least 15, at least 64 allowed)', () => {
    expect(TUNING_VALUES_V1.password.minLength).toBeGreaterThanOrEqual(15);
    expect(TUNING_VALUES_V1.password.maxLength).toBeGreaterThanOrEqual(64);
  });
});

describe('IdentityModule wiring', () => {
  it('provides the Argon2id hasher, reading parameters from TUNING_VALUES', async () => {
    const light = withHashing({ memoryKiB: 1024, timeCost: 1 });
    const moduleRef = await Test.createTestingModule({ imports: [ConfigModule, IdentityModule] })
      .overrideProvider(ENVIRONMENT)
      .useValue(testEnvironment())
      .overrideProvider(TUNING_VALUES)
      .useValue(light)
      .compile();
    const provided = moduleRef.get(PasswordHasher);
    expect(provided).toBeInstanceOf(Argon2PasswordHasher);
    const encoded = await provided.hash(PASSWORD);
    expect(encoded).toContain('$m=1024,t=1,p=1$');
    await moduleRef.close();
  });
});
