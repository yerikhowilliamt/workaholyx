import 'reflect-metadata';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { Test } from '@nestjs/testing';

import { CONFIGURED_VALUES, ConfigModule, ENVIRONMENT } from './config.module.js';
import { CONFIGURED_VALUES_V1, type ConfiguredValues } from './configured-values.js';
import type { Environment } from './environment.js';
import { testEnvironmentVariables } from '../testing/environment.js';

const FAKE_DATABASE_URL = 'postgres://fake_user:fake_password@127.0.0.1:5432/fake_db';

// Plausible names a deployment might try to use to change a §6.2 value.
const TAMPERING_ENV: Record<string, string> = {
  ATTACHMENT_MAX_BYTES: '1',
  ATTACHMENTS_MAX_BYTES: '1',
  MAX_ACTIVE_ATTACHMENTS_PER_CARD: '99',
  OBSERVED_CONTEXT_MS: '1',
  CONTEXT_REF_TTL_SECONDS: '1',
  WINDOW_ANCHOR_GRACE_MS: '1',
  ANCHOR_GRACE_SECONDS: '1',
  UPLOAD_ATTEMPT_MS: '1',
  CONFIGURED_VALUES: '{"windowAnchorGraceMs":1}',
  CONFIGURED_VALUES_VERSION: 'tampered',
};

describe('ConfigModule', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      DATABASE_URL: FAKE_DATABASE_URL,
      S3_BUCKET_ATTACHMENTS: 'fake-bucket',
      ...testEnvironmentVariables(),
    };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('provides the §6.2 values and the validated environment', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [ConfigModule] }).compile();

    expect(moduleRef.get<ConfiguredValues>(CONFIGURED_VALUES)).toBe(CONFIGURED_VALUES_V1);
    expect(moduleRef.get<Environment>(ENVIRONMENT)).toEqual({
      databaseUrl: FAKE_DATABASE_URL,
      apiHost: '127.0.0.1',
      apiPort: 3000,
      logLevel: 'info',
      trustedProxyAddresses: [],
      storage: {
        bucket: 'fake-bucket',
        endpoint: undefined,
        region: 'us-east-1',
        forcePathStyle: false,
        credentials: undefined,
      },
      workerReadinessFile: expect.stringContaining('workaholyx-worker-readiness.json'),
      authTokenKeys: { currentVersion: 1, keys: expect.any(Map) },
      appBaseUrl: 'https://app.workaholyx.test',
      mail: { smtpHost: '127.0.0.1', smtpPort: 1025, from: 'no-reply@workaholyx.test' },
      allowedOrigins: ['https://app.workaholyx.test'],
      googleClientId: 'fake-client-id-for-local-development.apps.googleusercontent.com',
    });
  });

  it('lets a test replace the configuration provider in the testing module', async () => {
    const shortened: ConfiguredValues = {
      ...CONFIGURED_VALUES_V1,
      windowAnchorGraceMs: 50,
      uploadAttemptMs: 100,
    };

    const moduleRef = await Test.createTestingModule({ imports: [ConfigModule] })
      .overrideProvider(CONFIGURED_VALUES)
      .useValue(shortened)
      .compile();

    const values = moduleRef.get<ConfiguredValues>(CONFIGURED_VALUES);
    expect(values.windowAnchorGraceMs).toBe(50);
    expect(values.uploadAttemptMs).toBe(100);
    // The override is local to that testing module.
    expect(CONFIGURED_VALUES_V1.windowAnchorGraceMs).toBe(60_000);
  });

  it('ignores environment variables for the §6.2 values', async () => {
    process.env = { ...process.env, ...TAMPERING_ENV };

    const moduleRef = await Test.createTestingModule({ imports: [ConfigModule] }).compile();

    // Compared with literal design values, not with the constant, so the test
    // also fails if the constant itself were built from the environment.
    const values = moduleRef.get<ConfiguredValues>(CONFIGURED_VALUES);
    expect(values.version).toBe('system-design-1.1');
    expect(values.attachments.maxBytes).toBe(10_000_000);
    expect(values.attachments.maxActivePerCard).toBe(5);
    expect(values.observedContextMs).toBe(15 * 60_000);
    expect(values.windowAnchorGraceMs).toBe(60_000);
    expect(values.uploadAttemptMs).toBe(15 * 60_000);
  });
});
