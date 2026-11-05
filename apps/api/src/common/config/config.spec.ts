import { Injectable } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppConfig, ConfigModule, type Environment, parseEnvironment } from './config.module';
import { CONFIGURED_VALUES, type ConfiguredValues } from './configured-values';

// Obviously fake; no real database is contacted by these tests.
const FAKE_DATABASE_URL = 'postgresql://test-user:fake-password-not-secret@127.0.0.1:55432/test';
const FAKE_S3_ENV = {
  S3_REGION: 'us-east-1',
  S3_BUCKET_ATTACHMENTS: 'fake-attachments-bucket',
};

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
  process.env = { ...savedEnv, DATABASE_URL: FAKE_DATABASE_URL, ...FAKE_S3_ENV };
  delete process.env.PORT;
  delete process.env.TRUSTED_PROXY_ADDRESSES;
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
    const minimal = parseEnvironment({ DATABASE_URL: FAKE_DATABASE_URL, ...FAKE_S3_ENV });

    expect(minimal).toEqual({
      port: 3000,
      databaseUrl: FAKE_DATABASE_URL,
      s3: {
        region: 'us-east-1',
        bucket: 'fake-attachments-bucket',
        endpoint: undefined,
        forcePathStyle: false,
        credentials: undefined,
      },
      trustedProxyAddresses: [],
    });
    expect(
      parseEnvironment({ DATABASE_URL: FAKE_DATABASE_URL, ...FAKE_S3_ENV, PORT: '4100' }).port,
    ).toBe(4100);
  });

  it('fails module startup with a message naming a missing required variable', async () => {
    delete process.env.DATABASE_URL;

    await expect(compileConfig()).rejects.toThrow('Invalid environment: DATABASE_URL (missing)');
  });

  it('names an invalid variable without printing its value', () => {
    const run = (): Environment =>
      parseEnvironment({
        ...FAKE_S3_ENV,
        DATABASE_URL: 'mysql://user:fake-secret-value@127.0.0.1/db',
        PORT: '70000',
      });

    expect(run).toThrow(/DATABASE_URL \(invalid: [^)]+\)/);
    expect(run).toThrow(/PORT \(invalid: [^)]+\)/);
    expect(run).not.toThrow(/fake-secret-value|70000/);
  });
});

describe('S3 settings', () => {
  const base = { DATABASE_URL: FAKE_DATABASE_URL, ...FAKE_S3_ENV };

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
      endpoint: 'http://127.0.0.1:9000',
      forcePathStyle: true,
      credentials: { accessKeyId: 'fake-access-key-id', secretAccessKey: 'fake-secret-access-key' },
    });
  });

  it('names a missing region and bucket', () => {
    const run = (): Environment => parseEnvironment({ DATABASE_URL: FAKE_DATABASE_URL });

    expect(run).toThrow(/S3_REGION \(missing\)/);
    expect(run).toThrow(/S3_BUCKET_ATTACHMENTS \(missing\)/);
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
  const base = { DATABASE_URL: FAKE_DATABASE_URL, ...FAKE_S3_ENV };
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
