// Argon2id behind the PasswordHasher port (System Design §8.1, B1.5), on the
// `argon2` package (libargon2, prebuilt binaries shipped inside the package, so
// the image's `--no-optional --ignore-scripts` install keeps them; ERR-015).
//
// The encoded form is the PHC string in the reference order
//   $argon2id$v=19$m=<KiB>,t=<passes>,p=<lanes>$<salt>$<hash>
// (unpadded standard base64). It is written here rather than by the package,
// whose 0.45 encoder orders the parameters `m,p,t`: the reference libargon2
// decoder accepts only `m,t,p`, and a stored hash should stay readable by any
// Argon2 implementation. Only this exact form is accepted back.
//
// Passwords are NFKC-normalized before hashing and verifying (NIST SP 800-63B),
// so the same characters typed on different keyboards give the same bytes. A
// string with an unpaired surrogate is refused: UTF-8 encoding would replace it
// with U+FFFD, and two different strings would then share one hash.
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';

import { Inject, Injectable } from '@nestjs/common';
import { argon2id, hash as argon2Hash, verify as argon2Verify } from 'argon2';

import { TUNING_VALUES } from '../config/config.module.js';
import type { TuningValues } from '../config/tuning-values.js';
import { PasswordHasher } from './password-hasher.js';

const ARGON2_VERSION = 0x13;

// At least 8 bytes of salt and 4 of hash (11 and 6 base64 characters); the
// digit limits keep Number() exact.
const ENCODED_ARGON2ID =
  /^\$argon2id\$v=19\$m=([1-9]\d{0,9}),t=([1-9]\d{0,9}),p=([1-9]\d{0,7})\$([A-Za-z0-9+/]{11,})\$([A-Za-z0-9+/]{6,})$/;

const UNPAIRED_SURROGATE = /\p{Cs}/u;

const generateSalt = promisify(randomBytes);

interface ParsedHash {
  readonly memoryKiB: number;
  readonly timeCost: number;
  readonly parallelism: number;
  readonly saltBytes: number;
  readonly hashBytes: number;
}

/** Bytes encoded by an unpadded base64 string of this length. */
function decodedLength(base64: string): number {
  return Math.floor((base64.length * 3) / 4);
}

export function parseArgon2idHash(encoded: string): ParsedHash | null {
  const match = ENCODED_ARGON2ID.exec(encoded);
  if (match === null) return null;
  const [, m, t, p, salt, digest] = match as unknown as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  // A length of 1 mod 4 is never valid unpadded base64.
  if (salt.length % 4 === 1 || digest.length % 4 === 1) return null;
  return {
    memoryKiB: Number(m),
    timeCost: Number(t),
    parallelism: Number(p),
    saltBytes: decodedLength(salt),
    hashBytes: decodedLength(digest),
  };
}

function toPhcBase64(bytes: Buffer): string {
  return bytes.toString('base64').replace(/=+$/, '');
}

@Injectable()
export class Argon2PasswordHasher extends PasswordHasher {
  private readonly parameters: TuningValues['passwordHashing'];

  constructor(@Inject(TUNING_VALUES) tuning: TuningValues) {
    super();
    this.parameters = tuning.passwordHashing;
  }

  async hash(password: string): Promise<string> {
    if (UNPAIRED_SURROGATE.test(password)) {
      throw new TypeError('password is not well-formed Unicode');
    }
    const { memoryKiB, timeCost, parallelism, hashLengthBytes, saltLengthBytes } = this.parameters;
    const salt = await generateSalt(saltLengthBytes);
    const digest = await argon2Hash(password.normalize('NFKC'), {
      type: argon2id,
      version: ARGON2_VERSION,
      memoryCost: memoryKiB,
      timeCost,
      parallelism,
      hashLength: hashLengthBytes,
      salt,
      raw: true,
    });
    return (
      `$argon2id$v=19$m=${String(memoryKiB)},t=${String(timeCost)},p=${String(parallelism)}` +
      `$${toPhcBase64(salt)}$${toPhcBase64(digest)}`
    );
  }

  async verify(password: string, encodedHash: string): Promise<boolean> {
    const parsed = parseArgon2idHash(encodedHash);
    if (parsed === null || UNPAIRED_SURROGATE.test(password)) return false;
    const ceiling = this.parameters.verifyCeiling;
    if (
      parsed.memoryKiB > ceiling.memoryKiB ||
      parsed.timeCost > ceiling.timeCost ||
      parsed.parallelism > ceiling.parallelism
    ) {
      return false;
    }
    try {
      return await argon2Verify(encodedHash, password.normalize('NFKC'));
    } catch {
      // libargon2 rejects parameters it cannot run (for example m < 8·p).
      return false;
    }
  }

  needsRehash(encodedHash: string): boolean {
    const parsed = parseArgon2idHash(encodedHash);
    if (parsed === null) return true;
    const current = this.parameters;
    return (
      parsed.memoryKiB !== current.memoryKiB ||
      parsed.timeCost !== current.timeCost ||
      parsed.parallelism !== current.parallelism ||
      parsed.saltBytes !== current.saltLengthBytes ||
      parsed.hashBytes !== current.hashLengthBytes
    );
  }
}
