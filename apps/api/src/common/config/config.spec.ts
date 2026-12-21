import { KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { inspect, parseEnv } from 'node:util';
import { Injectable } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { StartupError } from '../logging/logger.module';
import { AppConfig, ConfigModule, type Environment, parseEnvironment } from './config.module';
import { CONFIGURED_VALUES, type ConfiguredValues } from './configured-values';

// Obviously fake; no real database is contacted by these tests.
const FAKE_DATABASE_URL = 'postgresql://test-user:fake-password-not-secret@127.0.0.1:55432/test';
const FAKE_S3_ENV = {
  S3_REGION: 'us-east-1',
  S3_BUCKET_ATTACHMENTS: 'fake-attachments-bucket',
  S3_BUCKET_OPERATIONS: 'fake-operations-bucket',
};
/** base64url of readable fake text, so a key that leaked into a message would be easy to spot. */
const fakeKey = (text: string): string => Buffer.from(text).toString('base64url');
const FAKE_KEY_TEXT = 'workaholyx-fake-token-key-1-not-a-secret'; // 40 bytes
const FAKE_IDENTITY_ENV = {
  PUBLIC_ORIGIN: 'https://app.example.test',
  EMAILED_TOKEN_KEYS: `1:${fakeKey(FAKE_KEY_TEXT)}`,
};
const BASE_ENV = { DATABASE_URL: FAKE_DATABASE_URL, ...FAKE_S3_ENV, ...FAKE_IDENTITY_ENV };

@Injectable()
class GraceConsumer {
  constructor(private readonly config: AppConfig) {}

  graceSeconds(): number {
    return this.config.values.windowAnchorGraceSeconds;
  }
}

async function compileConfig(): Promise<AppConfig> {
  const moduleRef = await Test.createTestingModule({ imports: [ConfigModule] }).compile();
  return moduleRef.get(AppConfig);
}

/** SCREAMING_SNAKE names for every §6.2 key, both the leaf alone and the full path. */
function envNamesFor(value: object, path: string[] = []): string[] {
  return Object.entries(value).flatMap(([key, child]) => {
    const keyPath = [...path, key];
    if (typeof child === 'object' && child !== null && !Array.isArray(child)) {
      return envNamesFor(child as object, keyPath);
    }
    const snake = (parts: string[]): string =>
      parts.map((part) => part.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()).join('_');
    return [snake([key]), snake(keyPath)];
  });
}

let savedEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  savedEnv = process.env;
  process.env = { ...savedEnv, ...BASE_ENV };
  delete process.env.PORT;
  delete process.env.TRUSTED_PROXY_ADDRESSES;
  delete process.env.GOOGLE_CLIENT_ID;
  delete process.env.SMTP_URL;
  delete process.env.MAIL_FROM;
  delete process.env.REDIS_URL;
});

afterEach(() => {
  process.env = savedEnv;
});

describe('configured values (System Design §6.2)', () => {
  it('matches every value in the §6.2 table', () => {
    // Transcribed from docs/system-design.md §6.2 independently of configured-values.ts.
    const expected: ConfiguredValues = {
      attachments: { minSizeBytes: 1, maxSizeBytes: 10_000_000, maxActiveFilesPerCard: 5 },
      textLimits: {
        cardTitle: 200,
        cardDescription: 10_000,
        workSummary: 5_000,
        revisionReason: 5_000,
        cancellationReason: 5_000,
        disputeReason: 5_000,
        expectedOutcome: 5_000,
        decisionReason: 5_000,
        comment: 5_000,
        organizationName: 100,
        workspaceName: 100,
        boardName: 100,
        organizationDescription: 1_000,
        workspaceDescription: 1_000,
        boardDescription: 1_000,
        userName: 100,
        statusDisplayLabel: 40,
      },
      sessions: {
        idleExpirySeconds: 604_800, // 7 days
        absoluteExpirySeconds: 2_592_000, // 30 days
      },
      tokens: {
        emailVerificationSeconds: 86_400, // 24 hours
        passwordResetSeconds: 3_600, // 1 hour
        googleLinkStateSeconds: 600, // 10 minutes
        invitationSeconds: 604_800, // 7 days
      },
      emailedTokenDerivation: {
        hmacAlgorithm: 'sha256',
        tokenEncoding: 'base64url',
        verifierHashAlgorithm: 'sha256',
      },
      uploadAttemptSeconds: 900, // 15 minutes
      observedContextSeconds: 900, // 15 minutes
      operationIds: {
        maxAgeSeconds: 86_400, // 24 hours
        maxFutureSeconds: 600, // 10 minutes
        receiptRetentionSeconds: 604_800, // 7 days
      },
      windowAnchorGraceSeconds: 60,
      realtimeReauthorizationIntervalSeconds: 30,
      workspaceTimezoneFallback: 'UTC',
      personalSort: {
        keys: ['priority', 'dueAt', 'createdAt', 'id'],
        priorityOrder: ['HIGH', 'NORMAL', 'LOW'],
        noDueTimeLast: true,
      },
      deletionJournal: { retentionSeconds: 2_592_000, objectLockMode: 'GOVERNANCE' }, // 30 days
      backupRetentionSeconds: 604_800, // 7 days
    };

    // toStrictEqual also fails on any key that is missing or extra on either side.
    expect(CONFIGURED_VALUES).toStrictEqual(expected);
  });

  it('is frozen at every level, so code cannot change a value at runtime', () => {
    const unfrozen: string[] = [];
    const visit = (value: object, path: string): void => {
      if (!Object.isFrozen(value)) unfrozen.push(path);
      for (const [key, child] of Object.entries(value)) {
        if (typeof child === 'object' && child !== null) visit(child as object, `${path}.${key}`);
      }
    };
    visit(CONFIGURED_VALUES, 'CONFIGURED_VALUES');

    expect(unfrozen).toEqual([]);
  });
});

describe('environment validation', () => {
  it('parses a valid environment and defaults PORT to 3000', () => {
    const minimal = parseEnvironment(BASE_ENV);

    expect(minimal).toEqual({
      port: 3000,
      databaseUrl: FAKE_DATABASE_URL,
      s3: {
        region: 'us-east-1',
        bucket: 'fake-attachments-bucket',
        operationsBucket: 'fake-operations-bucket',
        endpoint: undefined,
        forcePathStyle: false,
        credentials: undefined,
      },
      trustedProxyAddresses: [],
      publicOrigin: 'https://app.example.test',
      emailedTokenKeys: {
        currentVersion: 1,
        keys: [{ version: 1, key: expect.any(KeyObject) as KeyObject }],
      },
      googleClientId: undefined,
      email: undefined,
      redisUrl: undefined,
    });
    expect(parseEnvironment({ ...BASE_ENV, PORT: '4100' }).port).toBe(4100);
  });

  it('fails module startup with a message naming a missing required variable', async () => {
    delete process.env.DATABASE_URL;

    const startup = compileConfig();

    await expect(startup).rejects.toThrow('Invalid environment: DATABASE_URL (missing)');
    // The class that lets the logger print the message at startup.
    await expect(startup).rejects.toBeInstanceOf(StartupError);
  });

  it('accepts the fake values of .env.example as they are', () => {
    const example = parseEnv(
      readFileSync(resolve(__dirname, '../../../../../.env.example'), 'utf8'),
    );

    expect(() => parseEnvironment(example)).not.toThrow();
  });

  it('names an invalid variable without printing its value', () => {
    const run = (): Environment =>
      parseEnvironment({
        ...BASE_ENV,
        DATABASE_URL: 'mysql://user:fake-secret-value@127.0.0.1/db',
        PORT: '70000',
      });

    expect(run).toThrow(/DATABASE_URL \(invalid: [^)]+\)/);
    expect(run).toThrow(/PORT \(invalid: [^)]+\)/);
    expect(run).not.toThrow(/fake-secret-value|70000/);
  });
});

describe('S3 settings', () => {
  const base = BASE_ENV;

  it('reads an endpoint, path-style flag and credential pair', () => {
    const { s3 } = parseEnvironment({
      ...base,
      S3_ENDPOINT: 'http://127.0.0.1:9000',
      S3_FORCE_PATH_STYLE: 'true',
      S3_ACCESS_KEY_ID: 'fake-access-key-id',
      S3_SECRET_ACCESS_KEY: 'fake-secret-access-key',
    });

    expect(s3).toEqual({
      region: 'us-east-1',
      bucket: 'fake-attachments-bucket',
      operationsBucket: 'fake-operations-bucket',
      endpoint: 'http://127.0.0.1:9000',
      forcePathStyle: true,
      credentials: { accessKeyId: 'fake-access-key-id', secretAccessKey: 'fake-secret-access-key' },
    });
  });

  it('names a missing region and bucket', () => {
    const run = (): Environment => parseEnvironment({ DATABASE_URL: FAKE_DATABASE_URL });

    expect(run).toThrow(/S3_REGION \(missing\)/);
    expect(run).toThrow(/S3_BUCKET_ATTACHMENTS \(missing\)/);
    expect(run).toThrow(/S3_BUCKET_OPERATIONS \(missing\)/);
  });

  it('requires the operations bucket: missing or empty stops startup and names only the variable', async () => {
    const withoutIt: Record<string, string> = { ...BASE_ENV };
    delete withoutIt.S3_BUCKET_OPERATIONS;
    const missing = (): Environment => parseEnvironment(withoutIt);
    const empty = (): Environment => parseEnvironment({ ...BASE_ENV, S3_BUCKET_OPERATIONS: '' });

    expect(missing).toThrow('Invalid environment: S3_BUCKET_OPERATIONS (missing)');
    // An empty value is invalid, not absent: the variable is not one of the optional ones.
    expect(empty).toThrow(/^Invalid environment: S3_BUCKET_OPERATIONS \(invalid: [^)]+\)$/);

    // The module path of the API: a StartupError that the logger prints, as for DATABASE_URL.
    delete process.env.S3_BUCKET_OPERATIONS;
    const startup = compileConfig();
    await expect(startup).rejects.toThrow('Invalid environment: S3_BUCKET_OPERATIONS (missing)');
    await expect(startup).rejects.toBeInstanceOf(StartupError);
  });

  it('requires the credential pair together and never prints a value', () => {
    const idOnly = (): Environment =>
      parseEnvironment({ ...base, S3_ACCESS_KEY_ID: 'fake-access-key-id' });
    const secretOnly = (): Environment =>
      parseEnvironment({ ...base, S3_SECRET_ACCESS_KEY: 'fake-secret-access-key' });

    expect(idOnly).toThrow(/S3_SECRET_ACCESS_KEY \(missing\)/);
    expect(secretOnly).toThrow(/S3_ACCESS_KEY_ID \(missing\)/);
    expect(idOnly).not.toThrow(/fake-access-key-id/);
    expect(secretOnly).not.toThrow(/fake-secret-access-key/);
  });

  it('names a set-together problem next to a variable that fails its own check', () => {
    const missing = (): Environment =>
      parseEnvironment({
        ...BASE_ENV,
        DATABASE_URL: undefined,
        S3_SECRET_ACCESS_KEY: 'fake-secret-access-key',
      });
    const invalid = (): Environment =>
      parseEnvironment({ ...BASE_ENV, PORT: 'fake-port', SMTP_URL: 'smtp://127.0.0.1:1025' });

    expect(missing).toThrow(/DATABASE_URL \(missing\).*S3_ACCESS_KEY_ID \(missing\)/);
    expect(missing).not.toThrow(/fake-secret-access-key/);
    expect(invalid).toThrow(/PORT \(invalid: [^)]+\).*MAIL_FROM \(missing\)/);
  });

  it('names each set-together problem once', () => {
    expect(() => parseEnvironment({ ...BASE_ENV, S3_ACCESS_KEY_ID: 'fake-access-key-id' })).toThrow(
      /^Invalid environment: S3_SECRET_ACCESS_KEY \(missing\)$/,
    );
  });

  it('rejects an invalid endpoint and path-style flag without printing them', () => {
    const run = (): Environment =>
      parseEnvironment({
        ...base,
        S3_ENDPOINT: 'ftp://fake-host-value.invalid',
        S3_FORCE_PATH_STYLE: 'fake-flag-value',
      });

    expect(run).toThrow(/S3_ENDPOINT \(invalid: [^)]+\)/);
    expect(run).toThrow(/S3_FORCE_PATH_STYLE \(invalid: [^)]+\)/);
    expect(run).not.toThrow(/fake-host-value|fake-flag-value/);
  });
});

describe('trusted proxy addresses', () => {
  const base = BASE_ENV;
  const parse = (value: string) => (): Environment =>
    parseEnvironment({ ...base, TRUSTED_PROXY_ADDRESSES: value });
  const invalid = (problem: string): string =>
    `Invalid environment: TRUSTED_PROXY_ADDRESSES (invalid: ${problem})`;

  it('defaults to an empty, frozen list when absent', () => {
    const { trustedProxyAddresses } = parseEnvironment(base);

    expect(trustedProxyAddresses).toEqual([]);
    expect(Object.isFrozen(trustedProxyAddresses)).toBe(true);
  });

  it('reads an empty or blank value as an empty list', () => {
    expect(parse('')().trustedProxyAddresses).toEqual([]);
    expect(parse('   ')().trustedProxyAddresses).toEqual([]);
  });

  it('reads one IPv4 address', () => {
    const { trustedProxyAddresses } = parse('10.0.0.1')();

    expect(trustedProxyAddresses).toEqual(['10.0.0.1']);
    expect(Object.isFrozen(trustedProxyAddresses)).toBe(true);
  });

  it('reads IPv4 and IPv6 entries with spaces around them', () => {
    expect(parse(' 10.0.0.2 ,  fd00::2 ')().trustedProxyAddresses).toEqual(['10.0.0.2', 'fd00::2']);
  });

  it('names an invalid entry without printing it', () => {
    const hostname = parse('10.0.0.1, fake-proxy-host.invalid');
    const range = parse('10.99.0.0/16');

    expect(hostname).toThrow(invalid('entry 2 is not an IP address'));
    expect(hostname).not.toThrow(/fake-proxy-host/);
    expect(range).toThrow(invalid('entry 1 is not an IP address'));
    expect(range).not.toThrow(/10\.99|\/16/);
  });

  it('fails module startup on an invalid entry without printing it', async () => {
    process.env.TRUSTED_PROXY_ADDRESSES = 'fake-proxy-host.invalid';
    const startup = compileConfig();

    await expect(startup).rejects.toThrow(invalid('entry 1 is not an IP address'));
    await expect(startup).rejects.not.toThrow(/fake-proxy-host/);
  });

  it('rejects an empty entry, including a trailing comma', () => {
    const between = parse('10.0.0.1,,10.0.0.2');
    const trailing = parse('10.0.0.1,');

    expect(between).toThrow(invalid('entry 2 is empty'));
    expect(trailing).toThrow(invalid('entry 2 is empty'));
    expect(between).not.toThrow(/10\.0\.0/);
  });

  it('rejects an address that repeats an earlier entry in any written form', () => {
    expect(parse('10.0.0.1, 10.0.0.1')).toThrow(invalid('entry 2 repeats entry 1'));
    expect(parse('::1, 0:0:0:0:0:0:0:1')).toThrow(invalid('entry 2 repeats entry 1'));
    expect(parse('10.0.0.5, fd00::5, ::ffff:10.0.0.5')).toThrow(invalid('entry 3 repeats entry 1'));
    expect(parse('10.0.0.1, 10.0.0.1')).not.toThrow(/10\.0\.0/);
  });

  it('stores IPv6 in the form Node reports a peer address', () => {
    expect(parse('0:0:0:0:0:0:0:1, FE80::A, 2001:DB8:0:0:1:0:0:1')().trustedProxyAddresses).toEqual(
      ['::1', 'fe80::a', '2001:db8::1:0:0:1'],
    );
  });

  it('rejects an IPv6 zone ID, which a peer address would only match by interface name', () => {
    const zoned = parse('fe80::1%fake-iface0');

    expect(zoned).toThrow(invalid('entry 1 has a zone ID'));
    expect(zoned).not.toThrow(/fake-iface0|fe80/);
  });

  it('stores an IPv4-mapped IPv6 address as plain IPv4', () => {
    expect(parse('::ffff:10.0.0.3, ::FFFF:a00:4')().trustedProxyAddresses).toEqual([
      '10.0.0.3',
      '10.0.0.4',
    ]);
  });

  it('rejects an IPv4-compatible IPv6 address, which Express would refuse at startup', () => {
    const dotted = parse('10.0.0.1, ::1.2.3.4');
    const problem = invalid('entry 2 is an IPv4-compatible IPv6 address');

    expect(dotted).toThrow(problem);
    expect(dotted).not.toThrow(/1\.2\.3\.4/);
    // Node writes these as `::1.2.3.4` and `::0.1.0.0`.
    expect(parse('10.0.0.1, 0::0102:0304')).toThrow(problem);
    expect(parse('10.0.0.1, ::1:0')).toThrow(problem);
    // The same range without a dotted peer form stays valid.
    expect(parse('::, ::1, ::2')().trustedProxyAddresses).toEqual(['::', '::1', '::2']);
  });
});

describe('public origin', () => {
  const parse = (value: string) => (): Environment =>
    parseEnvironment({ ...BASE_ENV, PUBLIC_ORIGIN: value });

  it('names a missing origin', () => {
    expect(() => parseEnvironment({ ...BASE_ENV, PUBLIC_ORIGIN: undefined })).toThrow(
      /PUBLIC_ORIGIN \(missing\)/,
    );
  });

  it('reads an https origin, with or without a port, and http for a loopback host', () => {
    for (const origin of [
      'https://app.example.test',
      'https://app.example.test:8443',
      'http://localhost:3000',
      'http://127.0.0.1:3000',
      'http://[::1]:3000',
    ]) {
      expect(parse(origin)().publicOrigin).toBe(origin);
    }
  });

  it('rejects anything but an exact origin, without printing it', () => {
    for (const value of [
      'https://fake-origin.example.test/app',
      'https://fake-origin.example.test/',
      'https://Fake-Origin.example.test',
      'https://fake-user:fake-pass@fake-origin.example.test',
      'https://fake-origin.example.test?fake-query',
      'https://fake-origin.example.test#fake-fragment',
      'https://fake-origin.example.test:443',
    ]) {
      const run = parse(value);

      expect(run).toThrow(
        'PUBLIC_ORIGIN (invalid: must be an origin only: scheme, lower-case host and optional non-default port, nothing else)',
      );
      expect(run).not.toThrow(/fake-/i);
    }
  });

  it('rejects http for a host that is not loopback', () => {
    for (const value of ['http://fake-origin.example.test', 'http://10.0.0.1:3000']) {
      const run = parse(value);

      expect(run).toThrow(
        'PUBLIC_ORIGIN (invalid: must use https unless the host is localhost, 127.0.0.1 or [::1])',
      );
      expect(run).not.toThrow(/fake-origin|10\.0\.0\.1/);
    }
  });

  it('rejects another scheme, a non-URL and an empty value', () => {
    expect(parse('ftp://fake-origin.example.test')).toThrow(
      'PUBLIC_ORIGIN (invalid: must use https, or http for a loopback host)',
    );
    expect(parse('fake-origin.example.test')).toThrow('PUBLIC_ORIGIN (invalid: is not a URL)');
    expect(parse('')).toThrow('PUBLIC_ORIGIN (invalid: is not a URL)');
  });
});

describe('emailed token keys', () => {
  const parse = (value: string) => (): Environment =>
    parseEnvironment({ ...BASE_ENV, EMAILED_TOKEN_KEYS: value });
  const invalid = (problem: string): string =>
    `Invalid environment: EMAILED_TOKEN_KEYS (invalid: ${problem})`;
  // Readable fake key texts; a message must never contain any of their encodings.
  const KEY_2 = fakeKey('workaholyx-fake-token-key-2-not-a-secret');
  const KEY_7 = fakeKey('workaholyx-fake-token-key-7-not-a-secret');
  const SHORT_KEY = fakeKey('fake-key-31-bytes-not-a-secret!'); // 31 bytes
  const LONG_KEY = fakeKey('fake-key-65-bytes-not-a-secret'.padEnd(65, '!')); // 65 bytes
  const KEYS = [fakeKey(FAKE_KEY_TEXT), KEY_2, KEY_7, SHORT_KEY, LONG_KEY];
  const keyTexts = new RegExp(KEYS.join('|'));
  // Every 8 characters of each form, escaped, so a fragment matches only its own text.
  const fragmentPattern = (forms: string[]): RegExp =>
    new RegExp(
      forms
        .flatMap((form) =>
          Array.from({ length: form.length - 7 }, (_, at) => form.slice(at, at + 8)),
        )
        .map((fragment) => fragment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('|'),
    );
  // Part of a key is key text too: no 8 characters of a key, of its bytes as text or of their hex.
  const keyFragments = fragmentPattern(
    KEYS.flatMap((key) => {
      const bytes = Buffer.from(key, 'base64url');
      return [key, bytes.toString('latin1'), bytes.toString('hex')];
    }),
  );

  it('builds fragment patterns that match regular-expression characters literally', () => {
    const text = 'fake+key*text?(1)[x]';

    expect(text).toMatch(fragmentPattern([text]));
    expect('fakeeekey').not.toMatch(fragmentPattern(['fake+key']));
  });

  it('names a missing key ring', () => {
    expect(() => parseEnvironment({ ...BASE_ENV, EMAILED_TOKEN_KEYS: undefined })).toThrow(
      /EMAILED_TOKEN_KEYS \(missing\)/,
    );
  });

  it('reads one key as a frozen ring whose key is a KeyObject that never prints its bytes', () => {
    const { emailedTokenKeys } = parseEnvironment(BASE_ENV);
    const [first] = emailedTokenKeys.keys;

    expect(emailedTokenKeys.currentVersion).toBe(1);
    expect(emailedTokenKeys.keys).toHaveLength(1);
    expect(first?.version).toBe(1);
    expect(first?.key.export()).toEqual(Buffer.from(FAKE_KEY_TEXT));
    expect(JSON.stringify(emailedTokenKeys)).not.toMatch(/fake-token-key|d29ya2Fob2x5eC1mYWtl/);
    expect(inspect(emailedTokenKeys, { depth: Infinity })).not.toMatch(keyFragments);
    expect(Object.isFrozen(emailedTokenKeys)).toBe(true);
    expect(Object.isFrozen(emailedTokenKeys.keys)).toBe(true);
    expect(Object.isFrozen(first)).toBe(true);
  });

  it('accepts keys of 32 and 64 bytes', () => {
    const exact32 = fakeKey('fake-key-32-bytes-not-a-secret!!');
    const exact64 = fakeKey('fake-key-64-bytes-not-a-secret'.padEnd(64, '!'));

    expect(parse(`1:${exact32},2:${exact64}`)().emailedTokenKeys.keys).toHaveLength(2);
  });

  it('orders keys from the highest version, which is current, ignoring spaces around entries', () => {
    const { emailedTokenKeys } = parse(
      ` 2:${KEY_2} , 32767:${KEY_7},1:${fakeKey(FAKE_KEY_TEXT)} `,
    )();

    expect(emailedTokenKeys.currentVersion).toBe(32_767);
    expect(emailedTokenKeys.keys.map((entry) => entry.version)).toEqual([32_767, 2, 1]);
    expect(emailedTokenKeys.keys[1]?.key.export()).toEqual(
      Buffer.from('workaholyx-fake-token-key-2-not-a-secret'),
    );
  });

  it.each([
    ['a repeated version', `1:${KEY_2},1:${KEY_7}`, 'entry 2 repeats the version of entry 1'],
    ['a key shorter than 32 bytes', `1:${SHORT_KEY}`, 'entry 1 key is shorter than 32 bytes'],
    ['a key longer than 64 bytes', `1:${LONG_KEY}`, 'entry 1 key is longer than 64 bytes'],
    ['an invalid base64url character', `1:${KEY_2}*`, 'entry 1 key is not unpadded base64url'],
    ['standard base64 characters', `1:${KEY_2}+/`, 'entry 1 key is not unpadded base64url'],
    ['padding', `1:${KEY_2}=`, 'entry 1 key is not unpadded base64url'],
    // KEY_2 is 40 bytes, so "==" is its correct pad; the case above has a wrong one.
    ['a correctly padded key', `1:${KEY_2}==`, 'entry 1 key is not unpadded base64url'],
    ['a non-canonical length', `1:${KEY_2}a`, 'entry 1 key is not unpadded base64url'],
    ['an empty key', '1:', 'entry 1 key is not unpadded base64url'],
    ['a space inside the entry', `1: ${KEY_2}`, 'entry 1 key is not unpadded base64url'],
    [
      'version 0',
      `0:${KEY_2}`,
      'entry 1 has an invalid version: 1 to 32767, no sign or leading zero',
    ],
    [
      'version 32768',
      `32768:${KEY_2}`,
      'entry 1 has an invalid version: 1 to 32767, no sign or leading zero',
    ],
    [
      'a leading zero',
      `01:${KEY_2}`,
      'entry 1 has an invalid version: 1 to 32767, no sign or leading zero',
    ],
    [
      'a sign',
      `+1:${KEY_2}`,
      'entry 1 has an invalid version: 1 to 32767, no sign or leading zero',
    ],
    [
      'a version that is not a number',
      `v1:${KEY_2}`,
      'entry 1 has an invalid version: 1 to 32767, no sign or leading zero',
    ],
    ['no version', KEY_2, 'entry 1 has no version'],
    ['an empty entry', `1:${KEY_2},,2:${KEY_7}`, 'entry 2 is empty'],
    ['a trailing comma', `1:${KEY_2},`, 'entry 2 is empty'],
    ['an empty value', '', 'entry 1 is empty'],
  ])('rejects %s without printing any part of a key', (_case, value, problem) => {
    const run = parse(value);

    expect(run).toThrow(invalid(problem));
    expect(run).not.toThrow(keyTexts);
    expect(run).not.toThrow(keyFragments);
  });

  it('fails module startup on an invalid key without printing it', async () => {
    process.env.EMAILED_TOKEN_KEYS = `1:${SHORT_KEY}`;
    const startup = compileConfig();

    await expect(startup).rejects.toThrow(invalid('entry 1 key is shorter than 32 bytes'));
    await expect(startup).rejects.toBeInstanceOf(StartupError);
    await expect(startup).rejects.not.toThrow(keyTexts);
    await expect(startup).rejects.not.toThrow(keyFragments);
  });
});

describe('Google client ID', () => {
  const FAKE_CLIENT_ID =
    '000000000000-fakeclientidnotreal0000000000000000.apps.googleusercontent.com';

  it('is off when absent or empty', () => {
    expect(parseEnvironment(BASE_ENV).googleClientId).toBeUndefined();
    expect(parseEnvironment({ ...BASE_ENV, GOOGLE_CLIENT_ID: '' }).googleClientId).toBeUndefined();
  });

  it('reads a web client ID', () => {
    expect(parseEnvironment({ ...BASE_ENV, GOOGLE_CLIENT_ID: FAKE_CLIENT_ID }).googleClientId).toBe(
      FAKE_CLIENT_ID,
    );
  });

  it('rejects another shape without printing it', () => {
    for (const value of [
      'fake-client-id-value',
      '000000000000-fakeclientid.apps.googleusercontent.com.fake-host.test',
      '000000000000-FakeClientId.apps.googleusercontent.com',
    ]) {
      const run = (): Environment => parseEnvironment({ ...BASE_ENV, GOOGLE_CLIENT_ID: value });

      expect(run).toThrow('GOOGLE_CLIENT_ID (invalid: must be a Google web client ID)');
      expect(run).not.toThrow(/fake/i);
    }
  });
});

describe('Redis URL', () => {
  const REDIS_URL = 'redis://fake-redis-user:fake-redis-password@redis.example.test:6379';

  it('is off when absent or empty', () => {
    expect(parseEnvironment(BASE_ENV).redisUrl).toBeUndefined();
    expect(parseEnvironment({ ...BASE_ENV, REDIS_URL: '' }).redisUrl).toBeUndefined();
  });

  it('reads redis and rediss addresses', () => {
    expect(parseEnvironment({ ...BASE_ENV, REDIS_URL }).redisUrl).toBe(REDIS_URL);
    expect(
      parseEnvironment({
        ...BASE_ENV,
        REDIS_URL: 'rediss://:fake-redis-password@redis.example.test',
      }).redisUrl,
    ).toBe('rediss://:fake-redis-password@redis.example.test');
  });

  it('refuses a URL without a password unless the host is a loopback address', () => {
    for (const value of [
      'redis://fake-redis.example.test:6379',
      'rediss://fake-redis.example.test:6380',
      'redis://fake-redis-user@fake-redis.example.test:6379',
      'redis://fake-redis-user:@fake-redis.example.test:6379',
      'redis://10.250.0.20:6379',
      'redis://[::ffff:127.0.0.1]:6379',
      'redis://127.1:6379',
      'redis://localhost.fake-redis.example.test:6379',
      // A loopback word before "@" is the user name, not the host.
      'redis://localhost@fake-redis.example.test:6379',
      'redis://127.0.0.1@fake-redis.example.test:6379',
      // A DNS name that starts like a loopback address.
      'redis://127.fake-redis.example.test:6379',
      // The client never reads a password from the query.
      'redis://fake-redis.example.test:6379/?password=fake-redis-password',
    ]) {
      const run = (): Environment => parseEnvironment({ ...BASE_ENV, REDIS_URL: value });

      expect(run).toThrow(
        'REDIS_URL (invalid: must hold a password unless the host is localhost, 127.0.0.0/8 or [::1])',
      );
      expect(run).not.toThrow(/fake-redis|10\.250|ffff/);
    }
  });

  it('refuses credentials that do not percent-decode and a path that is not a database number', () => {
    for (const [value, message] of [
      ['redis://:fake-redis-50%off@redis.example.test:6379', 'credentials must be percent-encoded'],
      [
        'redis://fake%zzuser:fake-redis-password@redis.example.test',
        'credentials must be percent-encoded',
      ],
      [
        'redis://:fake-redis-password@redis.example.test:6379/cache',
        'path must be empty or a database number',
      ],
      [
        'redis://:fake-redis-password@redis.example.test:6379/1/2',
        'path must be empty or a database number',
      ],
    ] as const) {
      const run = (): Environment => parseEnvironment({ ...BASE_ENV, REDIS_URL: value });

      expect(run).toThrow(`REDIS_URL (invalid: ${message})`);
      expect(run).not.toThrow(/fake|50%off|cache/);
    }
  });

  it('accepts encoded credentials and a database number', () => {
    for (const value of [
      'redis://:fake-redis-50%25off@redis.example.test:6379',
      'redis://:fake-redis-password@redis.example.test:6379/',
      'redis://:fake-redis-password@redis.example.test:6379/15',
    ]) {
      expect(parseEnvironment({ ...BASE_ENV, REDIS_URL: value }).redisUrl).toBe(value);
    }
  });

  it('accepts a loopback URL without a password', () => {
    for (const value of [
      'redis://localhost:6379',
      'redis://127.0.0.1:56379',
      'redis://127.0.0.2:6379',
      'redis://[::1]:6379',
      'rediss://LOCALHOST:6380',
    ]) {
      expect(parseEnvironment({ ...BASE_ENV, REDIS_URL: value }).redisUrl).toBe(value);
    }
  });

  it('rejects another shape without printing it', () => {
    for (const value of [
      'http://fake-redis-user:fake-redis-password@redis.example.test:6379',
      'fake-redis-user:fake-redis-password@redis.example.test:6379',
      'redis://',
    ]) {
      const run = (): Environment => parseEnvironment({ ...BASE_ENV, REDIS_URL: value });

      expect(run).toThrow(/REDIS_URL \(invalid: /);
      expect(run).not.toThrow(/fake-redis/);
    }
  });
});

describe('email settings', () => {
  const SMTP_URL = 'smtps://fake-smtp-user:fake-smtp-password@smtp.example.test:465';
  const MAIL_FROM = 'no-reply@fake-sender.example.test';

  it('is off when both are absent or empty', () => {
    expect(parseEnvironment(BASE_ENV).email).toBeUndefined();
    expect(parseEnvironment({ ...BASE_ENV, SMTP_URL: '', MAIL_FROM: '' }).email).toBeUndefined();
  });

  it('reads an smtp or smtps URL, with credentials, and a sender address', () => {
    const { email } = parseEnvironment({ ...BASE_ENV, SMTP_URL, MAIL_FROM });

    expect(email).toEqual({ smtpUrl: SMTP_URL, from: MAIL_FROM });
    expect(Object.isFrozen(email)).toBe(true);
    expect(
      parseEnvironment({ ...BASE_ENV, SMTP_URL: 'smtp://127.0.0.1:1025', MAIL_FROM }).email
        ?.smtpUrl,
    ).toBe('smtp://127.0.0.1:1025');
  });

  it('names MAIL_FROM when SMTP_URL is set without it, and never prints the URL', () => {
    const missing = (): Environment => parseEnvironment({ ...BASE_ENV, SMTP_URL });
    const empty = (): Environment => parseEnvironment({ ...BASE_ENV, SMTP_URL, MAIL_FROM: '' });

    expect(missing).toThrow('Invalid environment: MAIL_FROM (missing)');
    expect(empty).toThrow(
      'Invalid environment: MAIL_FROM (invalid: must be set together with SMTP_URL)',
    );
    expect(missing).not.toThrow(/fake-smtp|smtp\.example/);
  });

  it('names SMTP_URL when MAIL_FROM is set without it', () => {
    const run = (): Environment => parseEnvironment({ ...BASE_ENV, MAIL_FROM });

    expect(run).toThrow('Invalid environment: SMTP_URL (missing)');
    expect(run).not.toThrow(/fake-sender/);
  });

  it('rejects another scheme, a URL without a host and an invalid sender, without printing them', () => {
    const run = (smtpUrl: string, from: string) => (): Environment =>
      parseEnvironment({ ...BASE_ENV, SMTP_URL: smtpUrl, MAIL_FROM: from });

    for (const smtpUrl of ['https://fake-smtp-host.example.test', 'smtp://', 'fake-smtp-value']) {
      expect(run(smtpUrl, MAIL_FROM)).toThrow(/SMTP_URL \(invalid: [^)]+\)/);
      expect(run(smtpUrl, MAIL_FROM)).not.toThrow(/fake-smtp/);
    }
    const sender = run(SMTP_URL, 'Fake Sender <fake-sender-value@example.test>');

    expect(sender).toThrow(/MAIL_FROM \(invalid: [^)]+\)/);
    expect(sender).not.toThrow(/fake-sender|fake-smtp/i);
  });

  it('rejects credentials the worker could not percent-decode, without printing them', () => {
    const run = (smtpUrl: string) => (): Environment =>
      parseEnvironment({ ...BASE_ENV, SMTP_URL: smtpUrl, MAIL_FROM });

    for (const smtpUrl of [
      'smtp://fake-smtp-user:fake%smtp-password@127.0.0.1:1025',
      'smtps://fake%smtp-user@smtp.example.test',
      'smtps://fake-smtp-user:fake-smtp-password%FF@smtp.example.test',
    ]) {
      expect(run(smtpUrl)).toThrow(
        'Invalid environment: SMTP_URL (invalid: credentials must be percent-encoded)',
      );
      expect(run(smtpUrl)).not.toThrow(/fake/);
    }
    // An escape that decodes is accepted, as before.
    const encoded = 'smtps://fake%40smtp-user:fake%2Fsmtp-password@smtp.example.test:465';
    expect(parseEnvironment({ ...BASE_ENV, SMTP_URL: encoded, MAIL_FROM }).email?.smtpUrl).toBe(
      encoded,
    );
  });
});

describe('changing configured values', () => {
  it('a testing-module provider override changes the value a consumer sees', async () => {
    const shortGrace: ConfiguredValues = { ...CONFIGURED_VALUES, windowAnchorGraceSeconds: 1 };
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule],
      providers: [GraceConsumer],
    })
      .overrideProvider(AppConfig)
      .useValue(new AppConfig(parseEnvironment(process.env), shortGrace))
      .compile();

    expect(moduleRef.get(GraceConsumer).graceSeconds()).toBe(1);
  });

  it('an environment variable named after any §6.2 value does not change it', async () => {
    const names = envNamesFor(CONFIGURED_VALUES);
    // Sanity check that the names cover the values the tests above care about.
    expect(names).toEqual(
      expect.arrayContaining(['WINDOW_ANCHOR_GRACE_SECONDS', 'SESSIONS_IDLE_EXPIRY_SECONDS']),
    );
    for (const name of names) process.env[name] = '1';

    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule],
      providers: [GraceConsumer],
    }).compile();

    expect(moduleRef.get(GraceConsumer).graceSeconds()).toBe(60);
    expect(moduleRef.get(AppConfig).values).toBe(CONFIGURED_VALUES);
  });
});
