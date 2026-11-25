import { argon2, type Argon2Parameters } from 'node:crypto';
import {
  ARGON2ID_PARAMETERS,
  DUMMY_PASSWORD_HASH,
  hashPassword,
  verifyPassword,
} from './passwords';

// Obviously fake test passwords.
const PASSWORD = 'fake-password-for-tests';
const OTHER = 'fake-password-for-tests-2';
const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const REJECTED = 'Stored password hash is not a supported Argon2id PHC string.';

function rawArgon2id(parameters: Argon2Parameters): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    argon2('argon2id', parameters, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

const b64 = (bytes: Buffer): string => bytes.toString('base64').replace(/=+$/, '');

/** Splits a PHC string into its five `$` fields after the leading empty one. */
function fields(phc: string): string[] {
  return phc.split('$').slice(1);
}

describe('crypto.argon2', () => {
  it('reproduces the RFC 9106 section 5.3 Argon2id test vector', async () => {
    const tag = await rawArgon2id({
      message: Buffer.alloc(32, 0x01),
      nonce: Buffer.alloc(16, 0x02),
      secret: Buffer.alloc(8, 0x03),
      associatedData: Buffer.alloc(12, 0x04),
      memory: 32,
      passes: 3,
      parallelism: 4,
      tagLength: 32,
    });
    expect(tag.toString('hex')).toBe(
      '0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659',
    );
  });
});

describe('hashPassword and verifyPassword', () => {
  let stored: string;

  beforeAll(async () => {
    stored = await hashPassword(PASSWORD);
  });

  it('stores the PHC string with the current parameters, a 16-byte salt and a 32-byte hash', () => {
    const { memoryKiB, passes, parallelism } = ARGON2ID_PARAMETERS;
    expect(stored).toMatch(
      new RegExp(
        `^\\$argon2id\\$v=19\\$m=${String(memoryKiB)},t=${String(passes)},p=${String(parallelism)}\\$[A-Za-z0-9+/]{22}\\$[A-Za-z0-9+/]{43}$`,
      ),
    );
    const [, , , salt, hash] = fields(stored);
    expect(Buffer.from(salt ?? '', 'base64')).toHaveLength(16);
    expect(Buffer.from(hash ?? '', 'base64')).toHaveLength(32);
  });

  it('verifies the right password and refuses a wrong one', async () => {
    await expect(verifyPassword(stored, PASSWORD)).resolves.toBe(true);
    await expect(verifyPassword(stored, OTHER)).resolves.toBe(false);
    await expect(verifyPassword(stored, '')).resolves.toBe(false);
  });

  it('hashes and verifies without blocking the event loop', async () => {
    for (const work of [() => hashPassword(PASSWORD), () => verifyPassword(stored, PASSWORD)]) {
      const order: string[] = [];
      const done = work().then(() => order.push('argon2'));
      await new Promise((resolve) => setImmediate(resolve));
      order.push('event loop');
      await done;
      expect(order).toEqual(['event loop', 'argon2']);
    }
  });

  it('gives two different hashes for one password', async () => {
    const second = await hashPassword(PASSWORD);
    expect(second).not.toBe(stored);
    expect(fields(second)[3]).not.toBe(fields(stored)[3]);
    await expect(verifyPassword(second, PASSWORD)).resolves.toBe(true);
  });

  it.each([
    ['memory', 'm=19456,', 'm=19460,'],
    ['passes', ',t=2,', ',t=3,'],
    ['parallelism', ',p=1$', ',p=2$'],
  ])('fails when the stored %s is changed', async (_name, from, to) => {
    const changed = stored.replace(from, to);
    expect(changed).not.toBe(stored);
    await expect(verifyPassword(changed, PASSWORD)).resolves.toBe(false);
  });

  it.each([
    ['salt', 3],
    ['hash', 4],
  ])('fails when the stored %s is changed', async (_name, index) => {
    const parts = fields(stored);
    const value = parts[index] ?? '';
    parts[index] = (value.startsWith('A') ? 'B' : 'A') + value.slice(1);
    await expect(verifyPassword(`$${parts.join('$')}`, PASSWORD)).resolves.toBe(false);
  });

  it('reads the parameters stored in the string, not the current ones', async () => {
    const salt = Buffer.alloc(16, 0x5a);
    const hash = await rawArgon2id({
      message: Buffer.from(PASSWORD, 'utf8'),
      nonce: salt,
      memory: 8_192,
      passes: 1,
      parallelism: 2,
      tagLength: 32,
    });
    const older = `$argon2id$v=19$m=8192,t=1,p=2$${b64(salt)}$${b64(hash)}`;
    await expect(verifyPassword(older, PASSWORD)).resolves.toBe(true);
    await expect(verifyPassword(older, OTHER)).resolves.toBe(false);
  });

  it('normalizes the password with NFKC before hashing', async () => {
    // U+FB01 (the "fi" ligature) and U+0065 U+0301 (e and a combining acute) are NFKC-equal to
    // "fi" and U+00E9; the hash must not depend on how a device composed the characters.
    const composed = await hashPassword('fake-é-fi-password');
    await expect(verifyPassword(composed, 'fake-é-ﬁ-password')).resolves.toBe(true);
  });
});

describe('verifyPassword rejects stored values that are not our PHC form', () => {
  let stored: string;
  let salt: string;
  let hash: string;

  beforeAll(async () => {
    stored = await hashPassword(PASSWORD);
    [, , , salt = '', hash = ''] = fields(stored);
  });

  // The last character of 22 base64 characters carries 4 unused bits; setting one gives the same
  // bytes from a non-canonical text.
  function nonCanonical(text: string): string {
    const index = BASE64.indexOf(text.slice(-1));
    return text.slice(0, -1) + (BASE64[index | 1] ?? '');
  }

  it.each<[string, () => string]>([
    ['argon2i', () => stored.replace('$argon2id$', '$argon2i$')],
    ['argon2d', () => stored.replace('$argon2id$', '$argon2d$')],
    ['bcrypt', () => '$2b$12$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234'],
    ['version 16', () => stored.replace('$v=19$', '$v=16$')],
    ['a missing version', () => stored.replace('$v=19', '')],
    ['a missing parameter', () => stored.replace(',t=2', '')],
    ['an extra parameter', () => stored.replace(',p=1$', ',p=1,keyid=AAAA$')],
    ['an extra field', () => `${stored}$AAAA`],
    ['reordered parameters', () => stored.replace('m=19456,t=2,p=1', 't=2,m=19456,p=1')],
    ['a leading zero', () => stored.replace('t=2', 't=02')],
    ['padding', () => stored.replace(`$${salt}$`, `$${salt}==$`)],
    ['base64url characters', () => stored.replace(`$${salt}$`, `$-_${salt.slice(2)}$`)],
    ['a non-canonical salt', () => stored.replace(`$${salt}$`, `$${nonCanonical(salt)}$`)],
    ['a non-canonical hash', () => stored.replace(`$${hash}`, `$${nonCanonical(hash)}`)],
    ['a short salt', () => stored.replace(`$${salt}$`, `$${salt.slice(1)}$`)],
    ['memory above 64 MiB', () => stored.replace('m=19456', 'm=65537')],
    ['memory of 2^32 KiB', () => stored.replace('m=19456', 'm=4294967296')],
    ['memory below 8 KiB per lane', () => stored.replace('m=19456,t=2,p=1', 'm=31,t=2,p=4')],
    ['more than 10 passes', () => stored.replace('t=2', 't=11')],
    ['more than 4 lanes', () => stored.replace('p=1', 'p=5')],
    ['zero passes', () => stored.replace('t=2', 't=0')],
    ['an empty string', () => ''],
  ])('rejects %s', async (_name, build) => {
    const value = build();
    expect(value).not.toBe(stored);
    await expect(verifyPassword(value, PASSWORD)).rejects.toThrow(REJECTED);
  });

  it('names no part of the stored value in the error', async () => {
    const value = stored.replace('$argon2id$', '$argon2i$');
    // An Error argument makes Jest compare the whole message, not a substring.
    await expect(verifyPassword(value, PASSWORD)).rejects.toThrow(new Error(REJECTED));
  });
});

describe('DUMMY_PASSWORD_HASH', () => {
  it('carries the current parameters, so verifying it takes the same work', () => {
    const { memoryKiB, passes, parallelism, saltBytes, hashBytes } = ARGON2ID_PARAMETERS;
    const [algorithm, version, parameters, salt, hash] = fields(DUMMY_PASSWORD_HASH);
    expect([algorithm, version, parameters]).toEqual([
      'argon2id',
      'v=19',
      `m=${String(memoryKiB)},t=${String(passes)},p=${String(parallelism)}`,
    ]);
    expect(Buffer.from(salt ?? '', 'base64')).toHaveLength(saltBytes);
    expect(Buffer.from(hash ?? '', 'base64')).toHaveLength(hashBytes);
  });

  it('is a valid stored hash that no password matches', async () => {
    await expect(verifyPassword(DUMMY_PASSWORD_HASH, PASSWORD)).resolves.toBe(false);
    await expect(verifyPassword(DUMMY_PASSWORD_HASH, '')).resolves.toBe(false);
  });
});
