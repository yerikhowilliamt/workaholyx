import { describe, expect, it } from '@jest/globals';
import { createLoginRequestSchema, createRegisterRequestSchema } from '@workaholyx/contracts';

import { CONFIGURED_VALUES_V1 } from '../config/configured-values.js';
import { TUNING_VALUES_V1 } from '../config/tuning-values.js';
import { ACCOUNT_LIMITS } from './account-limits.js';

const register = createRegisterRequestSchema(ACCOUNT_LIMITS);
const login = createLoginRequestSchema(ACCOUNT_LIMITS);
/** U+1D400 MATHEMATICAL BOLD CAPITAL A: one code point, two UTF-16 units. */
const ASTRAL = '\u{1D400}';
const valid = { name: 'Ada', email: 'ada@example.test', password: 'p'.repeat(15) };

function passwordOk(password: string): boolean {
  return register.safeParse({ ...valid, password }).success;
}

describe('ACCOUNT_LIMITS', () => {
  it('takes the user name from §6.2 and the email and password bounds from the tuning values', () => {
    expect(ACCOUNT_LIMITS).toEqual({
      nameMaxLength: CONFIGURED_VALUES_V1.textLimits.userName,
      emailMaxLength: TUNING_VALUES_V1.account.emailMaxLength,
      passwordMinLength: TUNING_VALUES_V1.password.minLength,
      passwordMaxLength: TUNING_VALUES_V1.password.maxLength,
    });
    // The values decided at the B1.5 stop point and chosen in B1.6.
    expect(ACCOUNT_LIMITS).toEqual({
      nameMaxLength: 100,
      emailMaxLength: 254,
      passwordMinLength: 15,
      passwordMaxLength: 128,
    });
  });
});

describe('the register request schema', () => {
  it('trims the name and the email, and keeps the password as sent', () => {
    const password = '  spaces count too  ';
    expect(register.parse({ name: '  Ada  ', email: ' Ada@Example.test ', password })).toEqual({
      name: 'Ada',
      email: 'Ada@Example.test',
      password,
    });
  });

  it('counts the name in code points, after trimming', () => {
    expect(register.safeParse({ ...valid, name: `  ${ASTRAL.repeat(100)}  ` }).success).toBe(true);
    expect(register.safeParse({ ...valid, name: ASTRAL.repeat(101) }).success).toBe(false);
  });

  it('counts the password in code points after NFKC', () => {
    // U+FB01 (ﬁ) is one code point that NFKC turns into two ("fi").
    expect(passwordOk('ﬁ'.repeat(8))).toBe(true); // 16 after NFKC
    expect(passwordOk('ﬁ'.repeat(7))).toBe(false); // 14 after NFKC
    expect(passwordOk(ASTRAL.repeat(15))).toBe(true); // 15 code points, 30 UTF-16 units
    expect(passwordOk(ASTRAL.repeat(128))).toBe(true);
    expect(passwordOk(ASTRAL.repeat(129))).toBe(false);
  });

  it('refuses a password with an unpaired surrogate instead of letting the hasher throw', () => {
    expect(passwordOk(`${'p'.repeat(20)}\uD800`)).toBe(false);
  });

  it('never quotes the password in an issue message', () => {
    const password = 'shortsecret';
    const result = register.safeParse({ ...valid, password });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues.map((i) => i.message))).not.toContain(password);
  });

  it('bounds the email at 254 characters', () => {
    const local = 'a'.repeat(64);
    const domain = `${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(56)}.test`;
    const email254 = `${local}@${domain}`;
    expect(email254).toHaveLength(254);
    expect(register.safeParse({ ...valid, email: email254 }).success).toBe(true);
    expect(register.safeParse({ ...valid, email: `a${email254}` }).success).toBe(false);
  });
});

describe('the login request schema', () => {
  it('accepts any non-empty password up to the maximum (a stored one may predate the minimum)', () => {
    expect(login.safeParse({ email: valid.email, password: 'x' }).success).toBe(true);
    expect(login.safeParse({ email: valid.email, password: '' }).success).toBe(false);
    expect(login.safeParse({ email: valid.email, password: 'x'.repeat(129) }).success).toBe(false);
  });
});
