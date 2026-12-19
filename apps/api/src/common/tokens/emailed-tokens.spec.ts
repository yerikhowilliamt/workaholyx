import { parseEnvironment } from '../config/config.module';
import {
  deriveCurrentEmailedToken,
  deriveEmailedToken,
  isEmailedTokenFormat,
  tokenVerifier,
  type TokenKeyRing,
} from './emailed-tokens';

// Obviously fake keys: byte sequences, not secrets.
const KEY_1 = Buffer.from(Array.from({ length: 32 }, (_, index) => index)); // 00 01 .. 1f
const KEY_2 = Buffer.alloc(32, 0x22);
const KEY_3 = Buffer.alloc(48, 0x33);
// The UUIDv7 example of RFC 9562, Appendix A.6.
const ROW_ID = '017f22e2-79b0-7cc3-98c4-dc0c0c07398f';
const OTHER_ROW_ID = '017f22e2-79b0-7cc3-98c4-dc0c0c073990';

/** A key ring built the way the API builds it, from EMAILED_TOKEN_KEYS. */
function ring(entries: [version: number, key: Buffer][]): TokenKeyRing {
  return parseEnvironment({
    DATABASE_URL: 'postgresql://test-user:fake-password-not-secret@127.0.0.1:55432/test',
    S3_REGION: 'us-east-1',
    S3_BUCKET_ATTACHMENTS: 'fake-attachments-bucket',
    S3_BUCKET_OPERATIONS: 'fake-operations-bucket',
    PUBLIC_ORIGIN: 'https://app.example.test',
    EMAILED_TOKEN_KEYS: entries
      .map(([version, key]) => `${String(version)}:${key.toString('base64url')}`)
      .join(','),
  }).emailedTokenKeys;
}

describe('emailed tokens', () => {
  it('derives the known-answer token and its verifier', () => {
    // Computed with OpenSSL, independently of this code:
    //   { printf 'EMAIL_VERIFICATION\0'; printf '017f22e279b07cc398c4dc0c0c07398f' | xxd -r -p; } |
    //     openssl dgst -sha256 -mac HMAC -macopt hexkey:000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f -binary |
    //     openssl base64 -A | tr '+/' '-_' | tr -d '='
    //   printf '%s' "<token>" | openssl dgst -sha256
    const token = deriveEmailedToken(ring([[1, KEY_1]]), 1, 'EMAIL_VERIFICATION', ROW_ID);

    expect(token).toBe('Xpfo8sUzoSTQqwdyNikgOQLAW4J4AfQfZ6zYgI2fB50');
    expect(token).toHaveLength(43);
    expect(tokenVerifier(token).toString('hex')).toBe(
      '9e350b9375c4f7d8bde87750b098ecaa7b571f2a8cce7cb22c8a5e8c19b19bf6',
    );
  });

  it('reads the row ID as UUID bytes, so its letter case does not matter', () => {
    const keys = ring([[1, KEY_1]]);
    expect(deriveEmailedToken(keys, 1, 'EMAIL_VERIFICATION', ROW_ID.toUpperCase())).toBe(
      deriveEmailedToken(keys, 1, 'EMAIL_VERIFICATION', ROW_ID),
    );
  });

  it('gives another token for another purpose or another row ID', () => {
    const keys = ring([[1, KEY_1]]);
    const tokens = [
      deriveEmailedToken(keys, 1, 'EMAIL_VERIFICATION', ROW_ID),
      deriveEmailedToken(keys, 1, 'PASSWORD_RESET', ROW_ID),
      deriveEmailedToken(keys, 1, 'GOOGLE_LINK', ROW_ID),
      deriveEmailedToken(keys, 1, 'INVITATION', ROW_ID),
      deriveEmailedToken(keys, 1, 'EMAIL_VERIFICATION', OTHER_ROW_ID),
    ];
    expect(new Set(tokens).size).toBe(tokens.length);
  });

  it('derives with the highest version as the current one', () => {
    const keys = ring([
      [1, KEY_1],
      [3, KEY_3],
      [2, KEY_2],
    ]);
    const current = deriveCurrentEmailedToken(keys, 'PASSWORD_RESET', ROW_ID);

    expect(current.version).toBe(3);
    expect(current.token).toBe(deriveEmailedToken(keys, 3, 'PASSWORD_RESET', ROW_ID));
    expect(current.token).not.toBe(deriveEmailedToken(keys, 2, 'PASSWORD_RESET', ROW_ID));

    // Versions compare as numbers: 10 is current although "9" sorts above "10" as text.
    const wide = ring([
      [2, KEY_1],
      [10, KEY_3],
      [9, KEY_2],
    ]);
    expect(deriveCurrentEmailedToken(wide, 'PASSWORD_RESET', ROW_ID)).toEqual({
      version: 10,
      token: deriveEmailedToken(wide, 10, 'PASSWORD_RESET', ROW_ID),
    });
  });

  it('still derives a row of an older version after a newer key is added', () => {
    const before = ring([[1, KEY_1]]);
    const issued = deriveCurrentEmailedToken(before, 'EMAIL_VERIFICATION', ROW_ID);
    const after = ring([
      [2, KEY_2],
      [1, KEY_1],
    ]);

    expect(issued.version).toBe(1);
    expect(deriveEmailedToken(after, issued.version, 'EMAIL_VERIFICATION', ROW_ID)).toBe(
      issued.token,
    );
    expect(deriveCurrentEmailedToken(after, 'EMAIL_VERIFICATION', ROW_ID).version).toBe(2);
  });

  it('names only the version when the version is not in the ring', () => {
    const keys = ring([[1, KEY_1]]);
    const derive = (): string => deriveEmailedToken(keys, 9, 'EMAIL_VERIFICATION', ROW_ID);

    expect(derive).toThrow(new Error('Emailed token key version 9 is not in the key ring.'));
  });

  it('rejects a row ID that is not a UUID without echoing it', () => {
    const keys = ring([[1, KEY_1]]);
    expect(() => deriveEmailedToken(keys, 1, 'EMAIL_VERIFICATION', 'not-a-uuid')).toThrow(
      new TypeError('Emailed token row ID is not a UUID.'),
    );
  });

  it('accepts every derived token as the token format and nothing of another shape', () => {
    const keys = ring([[1, KEY_1]]);
    for (const purpose of ['EMAIL_VERIFICATION', 'PASSWORD_RESET', 'INVITATION'] as const) {
      expect(isEmailedTokenFormat(deriveEmailedToken(keys, 1, purpose, ROW_ID))).toBe(true);
    }
    const token = 'Xpfo8sUzoSTQqwdyNikgOQLAW4J4AfQfZ6zYgI2fB50';
    expect(isEmailedTokenFormat(token)).toBe(true);
    for (const other of [
      token.slice(1),
      `${token}A`,
      `${token.slice(1)}=`,
      `${token.slice(1)}+`,
      `${token.slice(1)}/`,
      ` ${token.slice(1)}`,
      `${token}\n`,
      '',
    ]) {
      expect(isEmailedTokenFormat(other)).toBe(false);
    }
  });
});
