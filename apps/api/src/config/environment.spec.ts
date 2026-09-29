import { describe, expect, it } from '@jest/globals';

import { EnvironmentValidationError, loadEnvironment } from './environment.js';

const FAKE_DATABASE_URL = 'postgres://fake_user:fake_password@127.0.0.1:5432/fake_db';
// The variables every valid environment needs.
const REQUIRED = { DATABASE_URL: FAKE_DATABASE_URL, S3_BUCKET_ATTACHMENTS: 'fake-bucket' };

function problemsOf(env: NodeJS.ProcessEnv): readonly string[] {
  try {
    loadEnvironment(env);
  } catch (error) {
    if (error instanceof EnvironmentValidationError) return error.problems;
    throw error;
  }
  throw new Error('expected loadEnvironment to throw');
}

describe('loadEnvironment', () => {
  it('applies defaults for optional variables', () => {
    expect(loadEnvironment(REQUIRED)).toEqual({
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
    });
  });

  it('reads the optional variables when set', () => {
    expect(
      loadEnvironment({
        ...REQUIRED,
        API_HOST: '0.0.0.0',
        API_PORT: '4000',
        LOG_LEVEL: 'warn',
        TRUSTED_PROXY_ADDRESSES: ' 10.0.0.2 , ::1,',
      }),
    ).toMatchObject({
      databaseUrl: FAKE_DATABASE_URL,
      apiHost: '0.0.0.0',
      apiPort: 4000,
      logLevel: 'warn',
      trustedProxyAddresses: ['10.0.0.2', '::1'],
    });
  });

  it('fails with a clear message when DATABASE_URL is missing or blank', () => {
    expect(() => loadEnvironment({})).toThrow(
      /Invalid environment configuration:\n {2}- DATABASE_URL is required/,
    );
    expect(problemsOf({ S3_BUCKET_ATTACHMENTS: 'fake-bucket', DATABASE_URL: '   ' })).toEqual([
      'DATABASE_URL is required (a postgres:// or postgresql:// connection URL)',
    ]);
  });

  it('rejects a non-PostgreSQL URL without echoing it', () => {
    const problems = problemsOf({ ...REQUIRED, DATABASE_URL: 'mysql://secret@host/db' });
    expect(problems).toEqual(['DATABASE_URL must start with postgres:// or postgresql://']);
    expect(problems.join()).not.toContain('secret');
  });

  it('reports every problem at once', () => {
    expect(problemsOf({ S3_BUCKET_ATTACHMENTS: 'fake-bucket', API_PORT: 'abc' })).toEqual([
      'DATABASE_URL is required (a postgres:// or postgresql:// connection URL)',
      'API_PORT must be an integer between 0 and 65535, got "abc"',
    ]);
    expect(problemsOf({ ...REQUIRED, API_PORT: '70000' })).toHaveLength(1);
  });

  it('rejects an unknown log level and a trusted proxy that is not an IP address', () => {
    expect(
      problemsOf({
        ...REQUIRED,
        LOG_LEVEL: 'loud',
        TRUSTED_PROXY_ADDRESSES: '10.0.0.2,proxy.internal',
      }),
    ).toEqual([
      'LOG_LEVEL must be one of fatal, error, warn, info, debug, trace, silent, got "loud"',
      'TRUSTED_PROXY_ADDRESSES must list IP addresses, got "proxy.internal"',
    ]);
  });

  describe('storage and worker readiness settings', () => {
    it('requires the attachments bucket', () => {
      expect(problemsOf({ DATABASE_URL: FAKE_DATABASE_URL })).toEqual([
        'S3_BUCKET_ATTACHMENTS is required (the attachments bucket name)',
      ]);
    });

    it('reads the S3 endpoint, region, path style and static credentials', () => {
      expect(
        loadEnvironment({
          ...REQUIRED,
          S3_ENDPOINT: 'http://127.0.0.1:9000',
          S3_REGION: 'eu-central-1',
          S3_FORCE_PATH_STYLE: 'true',
          S3_ACCESS_KEY_ID: 'fake_access_key',
          S3_SECRET_ACCESS_KEY: 'fake_secret_key',
          WORKER_READINESS_FILE: '/run/worker-ready.json',
        }),
      ).toMatchObject({
        storage: {
          bucket: 'fake-bucket',
          endpoint: 'http://127.0.0.1:9000',
          region: 'eu-central-1',
          forcePathStyle: true,
          credentials: { accessKeyId: 'fake_access_key', secretAccessKey: 'fake_secret_key' },
        },
        workerReadinessFile: '/run/worker-ready.json',
      });
    });

    it('accepts no credentials (the SDK default chain) but not half of a pair', () => {
      expect(loadEnvironment(REQUIRED).storage.credentials).toBeUndefined();
      const expected = [
        'S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY must be set together or not at all',
      ];
      expect(problemsOf({ ...REQUIRED, S3_ACCESS_KEY_ID: 'fake_access_key' })).toEqual(expected);
      expect(problemsOf({ ...REQUIRED, S3_SECRET_ACCESS_KEY: 'fake_secret_key' })).toEqual(
        expected,
      );
    });

    it('rejects a bad endpoint or path-style flag without echoing secrets', () => {
      const problems = problemsOf({
        ...REQUIRED,
        S3_ENDPOINT: 'ftp://user:fake_secret_key@host',
        S3_FORCE_PATH_STYLE: 'yes',
      });
      expect(problems).toEqual([
        'S3_ENDPOINT must be an http:// or https:// URL',
        'S3_FORCE_PATH_STYLE must be true or false, got "yes"',
      ]);
      expect(problems.join()).not.toContain('fake_secret_key');
    });
  });
});
