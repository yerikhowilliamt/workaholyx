import type { z } from 'zod';
// Imported through the package entry, so the test also proves every name is exported.
import {
  addPasswordRequestSchema,
  changePasswordRequestSchema,
  currentUserSchema,
  emailSchema,
  emailVerificationConfirmRequestSchema,
  emailedTokenSchema,
  googleCredentialRequestSchema,
  googleLinkStartSchema,
  loginRequestSchema,
  PASSWORD_LENGTH,
  passwordResetConfirmRequestSchema,
  passwordResetRequestSchema,
  passwordSchema,
  presentedPasswordSchema,
  registerRequestSchema,
} from '../index.js';

// Every value is fake.
const EMAIL = 'fake.user@example.com';
const PASSWORD = 'fake-password-1';
const TOKEN = 'A'.repeat(21) + '-_' + 'z'.repeat(20);
const ID_TOKEN = 'fake.id.token';

const GRINNING_FACE = '\u{1F600}'; // one code point, two UTF-16 code units
const HAN = '密'; // one code point, one code unit, three UTF-8 bytes
const LIGATURE_FI = 'ﬁ'; // NFKC: 'fi', two code points
const ARABIC_LIGATURE = 'ﷺ'; // NFKC: 18 code points
const E_ACUTE_DECOMPOSED = 'é'; // NFKC: one code point

/** The issues of a failed parse, after checking that none of them repeats the input. */
function issuesOf(schema: z.ZodType, input: unknown): z.core.$ZodIssue[] {
  const result = schema.safeParse(input);
  expect(result.success).toBe(false);
  const issues = result.error?.issues ?? [];
  const text = JSON.stringify(issues);
  for (const value of typeof input === 'object' && input !== null
    ? Object.values(input)
    : [input]) {
    if (typeof value === 'string' && value.trim().length > 2) {
      expect(text).not.toContain(JSON.stringify(value).slice(1, -1));
    }
  }
  return issues;
}

function codesOf(schema: z.ZodType, input: unknown): string[] {
  return issuesOf(schema, input).map((issue) => issue.code);
}

describe('emailSchema', () => {
  it('trims and lower-cases the address', () => {
    expect(emailSchema.parse('  Fake.User@Example.COM \n')).toBe(EMAIL);
  });

  it('accepts 254 characters and rejects 255', () => {
    const atLimit = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`;
    expect(atLimit).toHaveLength(254);

    expect(emailSchema.parse(atLimit)).toBe(atLimit);
    expect(codesOf(emailSchema, `${atLimit}d`)).toEqual(['too_big']);
  });

  it('counts the length after trimming', () => {
    const atLimit = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`;
    expect(emailSchema.parse(`  ${atLimit}  `)).toBe(atLimit);
  });

  it.each([
    ['a display-name form', 'Fake User <fake.user@example.com>'],
    ['no domain dot', 'fake.user@example'],
    ['no local part', '@example.com'],
    ['an IP literal', 'fake.user@[192.0.2.1]'],
    ['a quoted local part', '"fake user"@example.com'],
    ['a non-ASCII letter', 'faké.user@example.com'],
    ['a Kelvin sign that lower-cases to an ASCII letter', 'Kate@example.com'],
    ['two at signs', 'fake@user@example.com'],
    ['a blank value', '   '],
  ])('rejects %s', (_case, address) => {
    expect(codesOf(emailSchema, address)).toEqual(['invalid_format']);
  });

  it('accepts a punycode label and rejects a punycode top-level domain', () => {
    expect(emailSchema.parse('fake.user@xn--bcher-kva.example')).toBe(
      'fake.user@xn--bcher-kva.example',
    );
    expect(codesOf(emailSchema, 'fake.user@example.xn--p1ai')).toEqual(['invalid_format']);
  });

  it('rejects a value that is not a string', () => {
    expect(codesOf(emailSchema, 42)).toEqual(['invalid_type']);
  });
});

describe('passwordSchema (new passwords)', () => {
  it('accepts the bounds in code points with non-ASCII passwords', () => {
    const shortest = HAN.repeat(PASSWORD_LENGTH.min);
    const longest = GRINNING_FACE.repeat(PASSWORD_LENGTH.max);
    expect(longest).toHaveLength(2 * PASSWORD_LENGTH.max);

    expect(passwordSchema.parse(shortest)).toBe(shortest);
    expect(passwordSchema.parse(longest)).toBe(longest);
  });

  it('rejects one code point under the minimum with a too_small issue', () => {
    const issues = issuesOf(passwordSchema, HAN.repeat(PASSWORD_LENGTH.min - 1));
    expect(issues).toEqual([
      expect.objectContaining({ code: 'too_small', origin: 'string', minimum: 12, path: [] }),
    ]);
  });

  it('rejects one code point over the maximum with a too_big issue', () => {
    const issues = issuesOf(passwordSchema, GRINNING_FACE.repeat(PASSWORD_LENGTH.max + 1));
    expect(issues).toEqual([
      expect.objectContaining({ code: 'too_big', origin: 'string', maximum: 128, path: [] }),
    ]);
  });

  it('counts code points, not UTF-16 code units, at the minimum', () => {
    // 11 code points, 22 code units.
    expect(codesOf(passwordSchema, GRINNING_FACE.repeat(11))).toEqual(['too_small']);
  });

  it('counts after NFKC and returns the text as typed', () => {
    // 6 code points as typed, 12 after NFKC.
    const expands = LIGATURE_FI.repeat(6);
    expect(passwordSchema.parse(expands)).toBe(expands);

    // 8 code points as typed, 144 after NFKC.
    expect(codesOf(passwordSchema, ARABIC_LIGATURE.repeat(8))).toEqual(['too_big']);
    // 7 code points as typed, 126 after NFKC.
    expect(passwordSchema.safeParse(ARABIC_LIGATURE.repeat(7)).success).toBe(true);

    // 22 code points as typed, 11 after NFKC.
    expect(codesOf(passwordSchema, E_ACUTE_DECOMPOSED.repeat(11))).toEqual(['too_small']);
    expect(passwordSchema.parse(E_ACUTE_DECOMPOSED.repeat(12))).toBe(E_ACUTE_DECOMPOSED.repeat(12));
  });

  it('does not trim and has no composition rule', () => {
    const padded = `  ${'a'.repeat(9)} `;
    expect(passwordSchema.parse(padded)).toBe(padded);
    expect(passwordSchema.parse(' '.repeat(12))).toBe(' '.repeat(12));
    // Ten letters and two spaces: trimming would make it too short.
    expect(passwordSchema.parse(` ${'a'.repeat(10)} `)).toBe(` ${'a'.repeat(10)} `);
  });

  it.each([
    ['a lone high surrogate', `\uD800${'a'.repeat(15)}`],
    ['a lone low surrogate', `${'a'.repeat(15)}\uDC00`],
    ['a reversed surrogate pair', `\uDE00\uD83D${'a'.repeat(15)}`],
  ])('rejects %s with one custom issue', (_case, password) => {
    expect(issuesOf(passwordSchema, password)).toEqual([
      expect.objectContaining({ code: 'custom', message: 'Password must be valid Unicode text' }),
    ]);
  });

  it.each([
    ['too short', '\uD800'],
    ['too long', `\uD800${'a'.repeat(PASSWORD_LENGTH.max)}`],
  ])(
    'checks well-formedness first: an ill-formed password %s has only the custom issue',
    (_case, password) => {
      expect(issuesOf(passwordSchema, password)).toEqual([
        expect.objectContaining({ code: 'custom', message: 'Password must be valid Unicode text' }),
      ]);
    },
  );

  it('rejects a value that is not a string', () => {
    expect(codesOf(passwordSchema, 123456789012)).toEqual(['invalid_type']);
  });
});

describe('presentedPasswordSchema (sign-in and current password)', () => {
  it('accepts a password the new-password policy would refuse', () => {
    expect(presentedPasswordSchema.parse('short')).toBe('short');
    expect(presentedPasswordSchema.parse(' x ')).toBe(' x ');
  });

  it('accepts 1024 code points and rejects an empty value and 1025 code points', () => {
    // 1024 code points outside the BMP are 2048 UTF-16 code units: Zod counts code points.
    expect(presentedPasswordSchema.safeParse(GRINNING_FACE.repeat(1024)).success).toBe(true);
    expect(codesOf(presentedPasswordSchema, '')).toEqual(['too_small']);
    expect(issuesOf(presentedPasswordSchema, GRINNING_FACE.repeat(1025))).toEqual([
      expect.objectContaining({ code: 'too_big', maximum: 1024 }),
    ]);
  });

  it('holds the longest valid password in its most compact typed form', () => {
    // U+1F8F decomposes to four code points; 128 of them typed decomposed.
    const typed = 'ᾏ'.normalize('NFD').repeat(PASSWORD_LENGTH.max);
    expect(passwordSchema.safeParse(typed).success).toBe(true);
    expect(presentedPasswordSchema.safeParse(typed).success).toBe(true);
  });
});

describe('emailedTokenSchema', () => {
  it('accepts 43 characters of the base64url alphabet', () => {
    expect(emailedTokenSchema.parse(TOKEN)).toBe(TOKEN);
  });

  it.each([
    ['42 characters', TOKEN.slice(1)],
    ['44 characters', `${TOKEN}A`],
    ['a plus sign', `+${TOKEN.slice(1)}`],
    ['a slash', `/${TOKEN.slice(1)}`],
    ['padding', `${TOKEN.slice(1)}=`],
    ['surrounding whitespace', ` ${TOKEN} `],
    ['an empty value', ''],
  ])('rejects %s', (_case, token) => {
    expect(codesOf(emailedTokenSchema, token)).toEqual(['invalid_format']);
  });
});

describe('registerRequestSchema', () => {
  it('accepts a valid body and returns the normalized values', () => {
    expect(
      registerRequestSchema.parse({
        name: '  Fake User  ',
        email: ' Fake.User@Example.com',
        password: PASSWORD,
      }),
    ).toEqual({ name: 'Fake User', email: EMAIL, password: PASSWORD });
  });

  it('accepts a name of 100 code points outside the BMP and rejects 101', () => {
    const name = GRINNING_FACE.repeat(100);
    expect(name).toHaveLength(200);
    const body = { email: EMAIL, password: PASSWORD };

    expect(registerRequestSchema.parse({ ...body, name }).name).toBe(name);
    expect(issuesOf(registerRequestSchema, { ...body, name: `${name}${GRINNING_FACE}` })).toEqual([
      expect.objectContaining({ code: 'too_big', maximum: 100, path: ['name'] }),
    ]);
  });

  it.each([
    ['an empty name', ''],
    ['a blank name', ' \t　 '],
  ])('rejects %s', (_case, name) => {
    expect(issuesOf(registerRequestSchema, { name, email: EMAIL, password: PASSWORD })).toEqual([
      expect.objectContaining({ code: 'too_small', path: ['name'] }),
    ]);
  });

  it('rejects a name with a null character', () => {
    expect(
      issuesOf(registerRequestSchema, { name: 'Fake\u0000User', email: EMAIL, password: PASSWORD }),
    ).toEqual([
      expect.objectContaining({
        code: 'custom',
        message: 'Text must not contain a null character',
        path: ['name'],
      }),
    ]);
  });

  it('applies the email and password rules to their fields', () => {
    expect(
      issuesOf(registerRequestSchema, {
        name: 'Fake User',
        email: 'not-an-address',
        password: 'short',
      }),
    ).toEqual([
      expect.objectContaining({ code: 'invalid_format', path: ['email'] }),
      expect.objectContaining({ code: 'too_small', path: ['password'] }),
    ]);
  });

  it('rejects a missing field', () => {
    expect(issuesOf(registerRequestSchema, { name: 'Fake User', email: EMAIL })).toEqual([
      expect.objectContaining({ code: 'invalid_type', path: ['password'] }),
    ]);
  });
});

describe('loginRequestSchema', () => {
  it('accepts a valid body, normalizes the email and keeps the password as typed', () => {
    expect(
      loginRequestSchema.parse({ email: ' FAKE.USER@example.com ', password: ' short ' }),
    ).toEqual({ email: EMAIL, password: ' short ' });
  });

  it('applies the registration email rule', () => {
    expect(
      issuesOf(loginRequestSchema, { email: 'Fake <fake.user@example.com>', password: PASSWORD }),
    ).toEqual([expect.objectContaining({ code: 'invalid_format', path: ['email'] })]);
  });

  it('rejects an empty password', () => {
    expect(issuesOf(loginRequestSchema, { email: EMAIL, password: '' })).toEqual([
      expect.objectContaining({ code: 'too_small', path: ['password'] }),
    ]);
  });
});

describe('googleCredentialRequestSchema', () => {
  it('accepts an ID token up to 4096 characters', () => {
    expect(googleCredentialRequestSchema.parse({ idToken: ID_TOKEN })).toEqual({
      idToken: ID_TOKEN,
    });
    expect(googleCredentialRequestSchema.safeParse({ idToken: 'a'.repeat(4096) }).success).toBe(
      true,
    );
  });

  it('rejects an empty and an over-long ID token', () => {
    expect(codesOf(googleCredentialRequestSchema, { idToken: '' })).toEqual(['too_small']);
    expect(codesOf(googleCredentialRequestSchema, { idToken: 'a'.repeat(4097) })).toEqual([
      'too_big',
    ]);
  });
});

describe('emailVerificationConfirmRequestSchema', () => {
  it('accepts a token and rejects a malformed one', () => {
    expect(emailVerificationConfirmRequestSchema.parse({ token: TOKEN })).toEqual({ token: TOKEN });
    expect(issuesOf(emailVerificationConfirmRequestSchema, { token: TOKEN.slice(1) })).toEqual([
      expect.objectContaining({ code: 'invalid_format', path: ['token'] }),
    ]);
  });
});

describe('passwordResetRequestSchema', () => {
  it('accepts an email and normalizes it', () => {
    expect(passwordResetRequestSchema.parse({ email: ` ${EMAIL.toUpperCase()} ` })).toEqual({
      email: EMAIL,
    });
  });

  it('applies the registration email rule', () => {
    expect(codesOf(passwordResetRequestSchema, { email: 'fake.user@example' })).toEqual([
      'invalid_format',
    ]);
  });
});

describe('passwordResetConfirmRequestSchema', () => {
  it('accepts a token and a new password', () => {
    const body = { token: TOKEN, newPassword: PASSWORD };
    expect(passwordResetConfirmRequestSchema.parse(body)).toEqual(body);
  });

  it('applies the token and new-password rules', () => {
    expect(
      issuesOf(passwordResetConfirmRequestSchema, { token: `${TOKEN}=`, newPassword: 'short' }),
    ).toEqual([
      expect.objectContaining({ code: 'invalid_format', path: ['token'] }),
      expect.objectContaining({ code: 'too_small', path: ['newPassword'] }),
    ]);
  });
});

describe('addPasswordRequestSchema', () => {
  it('accepts a new password and applies the policy', () => {
    expect(addPasswordRequestSchema.parse({ newPassword: PASSWORD })).toEqual({
      newPassword: PASSWORD,
    });
    expect(issuesOf(addPasswordRequestSchema, { newPassword: 'short' })).toEqual([
      expect.objectContaining({ code: 'too_small', path: ['newPassword'] }),
    ]);
  });
});

describe('changePasswordRequestSchema', () => {
  it('bounds the current password only and applies the policy to the new one', () => {
    const body = { currentPassword: 'short', newPassword: PASSWORD };
    expect(changePasswordRequestSchema.parse(body)).toEqual(body);
    expect(
      issuesOf(changePasswordRequestSchema, { currentPassword: '', newPassword: 'short' }),
    ).toEqual([
      expect.objectContaining({ code: 'too_small', path: ['currentPassword'] }),
      expect.objectContaining({ code: 'too_small', path: ['newPassword'] }),
    ]);
  });
});

describe('new-password fields', () => {
  it.each([
    ['register', registerRequestSchema, 'password', { name: 'Fake User', email: EMAIL }],
    ['password-reset confirm', passwordResetConfirmRequestSchema, 'newPassword', { token: TOKEN }],
    ['add password', addPasswordRequestSchema, 'newPassword', {}],
    ['change password', changePasswordRequestSchema, 'newPassword', { currentPassword: PASSWORD }],
  ] as const)('%s applies the full new-password policy', (_route, schema, field, rest) => {
    // 6 code points as typed, 12 after NFKC: accepted and returned as typed.
    const expands = LIGATURE_FI.repeat(6);
    expect(schema.parse({ ...rest, [field]: expands })).toEqual({ ...rest, [field]: expands });
    // 22 code points as typed, 11 after NFKC.
    expect(issuesOf(schema, { ...rest, [field]: E_ACUTE_DECOMPOSED.repeat(11) })).toEqual([
      expect.objectContaining({ code: 'too_small', path: [field] }),
    ]);
    expect(issuesOf(schema, { ...rest, [field]: `\uD800${'a'.repeat(15)}` })).toEqual([
      expect.objectContaining({ code: 'custom', path: [field] }),
    ]);
  });
});

describe('request bodies', () => {
  it.each([
    ['register', registerRequestSchema, { name: 'Fake User', email: EMAIL, password: PASSWORD }],
    ['sign-in', loginRequestSchema, { email: EMAIL, password: PASSWORD }],
    ['Google credential', googleCredentialRequestSchema, { idToken: ID_TOKEN }],
    ['email-verification confirm', emailVerificationConfirmRequestSchema, { token: TOKEN }],
    ['password-reset request', passwordResetRequestSchema, { email: EMAIL }],
    [
      'password-reset confirm',
      passwordResetConfirmRequestSchema,
      { token: TOKEN, newPassword: PASSWORD },
    ],
    ['add password', addPasswordRequestSchema, { newPassword: PASSWORD }],
    [
      'change password',
      changePasswordRequestSchema,
      { currentPassword: PASSWORD, newPassword: PASSWORD },
    ],
  ] as const)('%s rejects an unknown key', (_route, schema, body) => {
    expect(schema.safeParse(body).success).toBe(true);
    expect(issuesOf(schema, { ...body, role: 'OWNER' })).toEqual([
      expect.objectContaining({ code: 'unrecognized_keys', keys: ['role'], path: [] }),
    ]);
  });
});

describe('currentUserSchema', () => {
  const user = {
    id: '019a5e1c-7b2d-7c3e-8f4a-5b6c7d8e9f01',
    name: 'Fake User',
    email: EMAIL,
    emailVerified: true,
    hasPassword: true,
    googleLinked: false,
  };

  it('accepts the current user', () => {
    expect(currentUserSchema.parse(user)).toEqual(user);
  });

  it('rejects a field the contract does not list', () => {
    expect(codesOf(currentUserSchema, { ...user, passwordHash: 'fake' })).toEqual([
      'unrecognized_keys',
    ]);
  });

  it('rejects an ID that is not a UUID and a missing flag', () => {
    expect(issuesOf(currentUserSchema, { ...user, id: 'user-1' })).toEqual([
      expect.objectContaining({ code: 'invalid_format', path: ['id'] }),
    ]);
    expect(issuesOf(currentUserSchema, { ...user, googleLinked: undefined })).toEqual([
      expect.objectContaining({ code: 'invalid_type', path: ['googleLinked'] }),
    ]);
  });
});

describe('googleLinkStartSchema', () => {
  const start = { nonce: TOKEN, expiresAt: new Date(Date.UTC(2026, 10, 13, 10, 0)).toISOString() };

  it('accepts a nonce and a UTC expiry as JSON serializes a Date', () => {
    expect(start.expiresAt).toBe('2026-11-13T10:00:00.000Z');
    expect(googleLinkStartSchema.parse(start)).toEqual(start);
  });

  it.each([
    ['an offset other than UTC', '2026-11-13T17:00:00.000+07:00'],
    ['no milliseconds', '2026-11-13T10:00:00Z'],
    ['a date only', '2026-11-13'],
  ])('rejects an expiry with %s', (_case, expiresAt) => {
    expect(issuesOf(googleLinkStartSchema, { ...start, expiresAt })).toEqual([
      expect.objectContaining({ code: 'invalid_format', path: ['expiresAt'] }),
    ]);
  });

  it('rejects a nonce that is not a token and an extra field', () => {
    expect(issuesOf(googleLinkStartSchema, { ...start, nonce: 'not-a-token' })).toEqual([
      expect.objectContaining({ code: 'invalid_format', path: ['nonce'] }),
    ]);
    expect(codesOf(googleLinkStartSchema, { ...start, userId: 'fake' })).toEqual([
      'unrecognized_keys',
    ]);
  });
});
