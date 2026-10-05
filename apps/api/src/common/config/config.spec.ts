import { Injectable } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppConfig, ConfigModule, type Environment, parseEnvironment } from './config.module';
import { CONFIGURED_VALUES, type ConfiguredValues } from './configured-values';

// Obviously fake; no real database is contacted by these tests.
const FAKE_DATABASE_URL = 'postgresql://test-user:fake-password-not-secret@127.0.0.1:55432/test';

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
  process.env = { ...savedEnv, DATABASE_URL: FAKE_DATABASE_URL };
  delete process.env.PORT;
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
    expect(parseEnvironment({ DATABASE_URL: FAKE_DATABASE_URL })).toEqual({
      port: 3000,
      databaseUrl: FAKE_DATABASE_URL,
    });
    expect(parseEnvironment({ DATABASE_URL: FAKE_DATABASE_URL, PORT: '4100' }).port).toBe(4100);
  });

  it('fails module startup with a message naming a missing required variable', async () => {
    delete process.env.DATABASE_URL;

    await expect(compileConfig()).rejects.toThrow('Invalid environment: DATABASE_URL (missing)');
  });

  it('names an invalid variable without printing its value', () => {
    const run = (): Environment =>
      parseEnvironment({
        DATABASE_URL: 'mysql://user:fake-secret-value@127.0.0.1/db',
        PORT: '70000',
      });

    expect(run).toThrow(/DATABASE_URL \(invalid: [^)]+\)/);
    expect(run).toThrow(/PORT \(invalid: [^)]+\)/);
    expect(run).not.toThrow(/fake-secret-value|70000/);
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
