import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';

// Password hashing: Argon2id from OpenSSL through node:crypto, stored as a PHC string
// (ERD PasswordCredential.passwordHash, "encoded hash including parameters"):
//
//   $argon2id$v=19$m=<KiB>,t=<passes>,p=<lanes>$<salt>$<hash>
//
// salt (16 bytes) and hash (32 bytes) in standard base64 without padding; v=19 is Argon2 1.3.
// The password is NFKC-normalized, then UTF-8 encoded (NIST SP 800-63B 5.1.1.2), so the same
// password typed on another device gives the same bytes. This encoding is permanent: changing it
// would make every stored hash unverifiable.

/** OWASP Argon2id parameters, confirmed by the benchmark in the arm64 runtime image. */
export const ARGON2ID_PARAMETERS = {
  memoryKiB: 19_456,
  passes: 2,
  parallelism: 1,
  saltBytes: 16,
  hashBytes: 32,
} as const;

// Upper bounds on stored parameters: a tampered row cannot make a verification exhaust memory
// (4 libuv threads x 64 MiB stays under the API's 384 MiB limit) or run for minutes.
const MAX_MEMORY_KIB = 65_536;
const MAX_PASSES = 10;
const MAX_PARALLELISM = 4;

/**
 * Verified for an unknown email, so that the answer takes the same work as for a known one.
 * Zero salt and zero hash: no password matches it. passwords.spec.ts checks that it carries
 * ARGON2ID_PARAMETERS.
 */
export const DUMMY_PASSWORD_HASH = `$argon2id$v=19$m=19456,t=2,p=1$${'A'.repeat(22)}$${'A'.repeat(43)}`;

const PHC =
  /^\$argon2id\$v=19\$m=([1-9]\d*),t=([1-9]\d*),p=([1-9]\d*)\$([A-Za-z0-9+/]{22})\$([A-Za-z0-9+/]{43})$/;

interface Argon2idHash {
  readonly memoryKiB: number;
  readonly passes: number;
  readonly parallelism: number;
  readonly salt: Buffer;
  readonly hash: Buffer;
}

function derive(
  password: string,
  params: Omit<Argon2idHash, 'hash'>,
  hashBytes: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    argon2(
      'argon2id',
      {
        message: Buffer.from(password.normalize('NFKC'), 'utf8'),
        nonce: params.salt,
        memory: params.memoryKiB,
        passes: params.passes,
        parallelism: params.parallelism,
        tagLength: hashBytes,
      },
      (error, key) => {
        if (error) reject(error);
        else resolve(key);
      },
    );
  });
}

const encode = (bytes: Buffer): string => bytes.toString('base64').replace(/=+$/, '');

/** Decodes canonical unpadded base64 only: the text must be exactly what encoding gives back. */
function decode(text: string): Buffer | null {
  const bytes = Buffer.from(text, 'base64');
  return encode(bytes) === text ? bytes : null;
}

/** Parses a stored hash strictly; null for anything that is not our exact PHC form in bounds. */
function parse(stored: string): Argon2idHash | null {
  const match = PHC.exec(stored);
  if (match === null) return null;
  const [, m, t, p, saltText, hashText] = match as unknown as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const [memoryKiB, passes, parallelism] = [Number(m), Number(t), Number(p)];
  if (parallelism > MAX_PARALLELISM || passes > MAX_PASSES) return null;
  if (memoryKiB < 8 * parallelism || memoryKiB > MAX_MEMORY_KIB) return null;
  const salt = decode(saltText);
  const hash = decode(hashText);
  if (salt === null || hash === null) return null;
  return { memoryKiB, passes, parallelism, salt, hash };
}

/** Hashes a password with a fresh random salt and the current parameters. */
export async function hashPassword(password: string): Promise<string> {
  const { memoryKiB, passes, parallelism, saltBytes, hashBytes } = ARGON2ID_PARAMETERS;
  const salt = randomBytes(saltBytes);
  const hash = await derive(password, { memoryKiB, passes, parallelism, salt }, hashBytes);
  return `$argon2id$v=19$m=${String(memoryKiB)},t=${String(passes)},p=${String(parallelism)}$${encode(salt)}$${encode(hash)}`;
}

/**
 * Verifies a password against a stored hash with the parameters stored in it, comparing in
 * constant time. Throws (without the stored text) when the stored value is not a valid hash:
 * a corrupt or tampered row is a data error, not a wrong password.
 */
export async function verifyPassword(stored: string, password: string): Promise<boolean> {
  const parsed = parse(stored);
  if (parsed === null)
    throw new Error('Stored password hash is not a supported Argon2id PHC string.');
  const candidate = await derive(password, parsed, parsed.hash.length);
  return timingSafeEqual(candidate, parsed.hash);
}
