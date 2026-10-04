import { describe, expect, it } from '@jest/globals';

import { testEnvironmentVariables } from '../testing/environment.js';
import { EnvironmentValidationError, loadEnvironment } from './environment.js';

const FAKE_DATABASE_URL = 'postgres://fake_user:fake_password@127.0.0.1:5432/fake_db';
// The variables every valid environment needs.
const REQUIRED = {
  DATABASE_URL: FAKE_DATABASE_URL,
  S3_BUCKET_ATTACHMENTS: 'fake-bucket',
  ...testEnvironmentVariables(),
};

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
      authTokenKeys: { currentVersion: 1, keys: expect.any(Map) },
      appBaseUrl: 'https://app.workaholyx.test',
      mail: { smtpHost: '127.0.0.1', smtpPort: 1025, from: 'no-reply@workaholyx.test' },
      allowedOrigins: ['https://app.workaholyx.test'],
      googleClientId: 'fake-client-id-for-local-development.apps.googleusercontent.com',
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
    expect(problemsOf({ ...REQUIRED, DATABASE_URL: '   ' })).toEqual([
      'DATABASE_URL is required (a postgres:// or postgresql:// connection URL)',
    ]);
  });

  it('rejects a non-PostgreSQL URL without echoing it', () => {
    const problems = problemsOf({ ...REQUIRED, DATABASE_URL: 'mysql://secret@host/db' });
    expect(problems).toEqual(['DATABASE_URL must start with postgres:// or postgresql://']);
    expect(problems.join()).not.toContain('secret');
  });

  it('reports every problem at once', () => {
    expect(problemsOf({ ...REQUIRED, DATABASE_URL: undefined, API_PORT: 'abc' })).toEqual([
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
      expect(problemsOf({ ...REQUIRED, S3_BUCKET_ATTACHMENTS: undefined })).toEqual([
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

  describe('emailed-token keys (System Design §6.2, D-21)', () => {
    const KEY_1 = 'ZmFrZS10ZXN0LW9ubHkta2V5LW5vdC1hLXNlY3JldC0x';
    const KEY_2 = 'ZmFrZS10ZXN0LW9ubHkta2V5LW5vdC1hLXNlY3JldC0y';
    const SHORT_KEY = 'c2hvcnQta2V5'; // "short-key", 9 bytes

    it('loads every version and the current one', () => {
      const { authTokenKeys } = loadEnvironment({
        ...REQUIRED,
        AUTH_TOKEN_KEYS: `1:${KEY_1}, 2:${KEY_2}`,
        AUTH_TOKEN_CURRENT_KEY_VERSION: '2',
      });

      expect(authTokenKeys.currentVersion).toBe(2);
      expect([...authTokenKeys.keys.keys()]).toEqual([1, 2]);
      expect(authTokenKeys.keys.get(1)).toEqual(Buffer.from(KEY_1, 'base64url'));
      expect(authTokenKeys.keys.get(2)).toEqual(Buffer.from(KEY_2, 'base64url'));
    });

    it('fails at startup when the key set or the current version is missing', () => {
      expect(
        problemsOf({
          ...REQUIRED,
          AUTH_TOKEN_KEYS: undefined,
          AUTH_TOKEN_CURRENT_KEY_VERSION: undefined,
        }),
      ).toEqual([
        'AUTH_TOKEN_KEYS is required (comma-separated <version>:<base64url key> entries)',
        'AUTH_TOKEN_CURRENT_KEY_VERSION is required (the version new tokens use)',
      ]);
    });

    it('fails at startup when the current version has no key', () => {
      expect(problemsOf({ ...REQUIRED, AUTH_TOKEN_CURRENT_KEY_VERSION: '2' })).toEqual([
        'AUTH_TOKEN_CURRENT_KEY_VERSION 2 has no valid key in AUTH_TOKEN_KEYS',
      ]);
      // The current key is present but too short: still no valid current key.
      expect(problemsOf({ ...REQUIRED, AUTH_TOKEN_KEYS: `1:${SHORT_KEY}` })).toEqual([
        'AUTH_TOKEN_KEYS version 1 must decode to at least 32 bytes',
        'AUTH_TOKEN_CURRENT_KEY_VERSION 1 has no valid key in AUTH_TOKEN_KEYS',
      ]);
    });

    it('rejects malformed entries without echoing key material', () => {
      const problems = problemsOf({
        ...REQUIRED,
        AUTH_TOKEN_KEYS: `1:${KEY_1},${KEY_2},0:${KEY_2},3:not+base64url/${KEY_2},1:${KEY_2}`,
      });

      expect(problems).toEqual([
        'AUTH_TOKEN_KEYS entry 2 must start with a version from 1 to 32767 and a colon',
        'AUTH_TOKEN_KEYS entry 3 must start with a version from 1 to 32767 and a colon',
        'AUTH_TOKEN_KEYS version 3 must be base64url-encoded',
        'AUTH_TOKEN_KEYS lists version 1 more than once',
      ]);
      for (const secret of [KEY_1, KEY_2, 'not+base64url']) {
        expect(problems.join()).not.toContain(secret);
      }
    });

    it('rejects a current version outside the smallint range of token_key_version', () => {
      expect(problemsOf({ ...REQUIRED, AUTH_TOKEN_CURRENT_KEY_VERSION: '40000' })).toEqual([
        'AUTH_TOKEN_CURRENT_KEY_VERSION must be an integer from 1 to 32767',
      ]);
    });
  });

  describe('link origin and mail settings', () => {
    it('drops a trailing slash from APP_BASE_URL', () => {
      expect(
        loadEnvironment({ ...REQUIRED, APP_BASE_URL: 'https://app.workaholyx.test/' }).appBaseUrl,
      ).toBe('https://app.workaholyx.test');
    });

    it('rejects an APP_BASE_URL that is not a plain http(s) origin, without echoing it', () => {
      expect(problemsOf({ ...REQUIRED, APP_BASE_URL: 'mailto:someone@example.test' })).toEqual([
        'APP_BASE_URL must be an http:// or https:// URL',
      ]);
      const problems = problemsOf({
        ...REQUIRED,
        APP_BASE_URL: 'https://user:fake_secret@app.workaholyx.test/?x=1',
      });
      expect(problems).toEqual([
        'APP_BASE_URL must not contain credentials, a query or a fragment',
      ]);
      expect(problems.join()).not.toContain('fake_secret');
    });

    it('requires the SMTP host, port and sender', () => {
      expect(
        problemsOf({
          ...REQUIRED,
          APP_BASE_URL: undefined,
          SMTP_HOST: undefined,
          SMTP_PORT: undefined,
          MAIL_FROM: undefined,
        }),
      ).toEqual([
        'APP_BASE_URL is required (the public origin used in email links)',
        'SMTP_HOST is required',
        'SMTP_PORT is required',
        'MAIL_FROM is required (the sender address)',
      ]);
    });

    it('rejects a bad SMTP port and a sender that is not a plain address', () => {
      expect(
        problemsOf({ ...REQUIRED, SMTP_PORT: '0', MAIL_FROM: 'Workaholyx <no-reply@x.test>' }),
      ).toEqual([
        'SMTP_PORT must be an integer between 1 and 65535, got "0"',
        'MAIL_FROM must be a plain email address',
      ]);
    });
  });

  describe('allowed origins (B1.9, System Design §8.1)', () => {
    it('is required', () => {
      expect(problemsOf({ ...REQUIRED, ALLOWED_ORIGINS: ' ' })).toEqual([
        'ALLOWED_ORIGINS is required (comma-separated origins of the web app)',
      ]);
    });

    it('stores each origin the way a browser serializes it, once', () => {
      expect(
        loadEnvironment({
          ...REQUIRED,
          ALLOWED_ORIGINS:
            ' HTTPS://App.Workaholyx.test:443 , http://localhost:3001/,https://app.workaholyx.test',
        }).allowedOrigins,
      ).toEqual(['https://app.workaholyx.test', 'http://localhost:3001']);
    });

    it.each([
      ['a wildcard', '*'],
      ['a wildcard host', 'https://*.workaholyx.test'],
      ['the null origin', 'null'],
      ['another scheme', 'ftp://files.workaholyx.test'],
      ['an empty entry', 'https://app.workaholyx.test,,'],
    ])('rejects %s', (_name, value) => {
      const problems = problemsOf({ ...REQUIRED, ALLOWED_ORIGINS: value });
      expect(problems.length).toBeGreaterThan(0);
      for (const problem of problems) {
        expect(problem).toMatch(
          /^ALLOWED_ORIGINS entry \d+ must be an http:\/\/ or https:\/\/ origin$/,
        );
      }
    });

    it.each([
      ['a path', 'https://app.workaholyx.test/app'],
      ['a query', 'https://app.workaholyx.test/?x=1'],
      ['an empty query', 'https://app.workaholyx.test/?'],
      ['a fragment', 'https://app.workaholyx.test/#x'],
    ])('rejects an entry with %s', (_name, value) => {
      expect(problemsOf({ ...REQUIRED, ALLOWED_ORIGINS: value })).toEqual([
        'ALLOWED_ORIGINS entry 1 must be an origin only (no path, query, fragment or credentials)',
      ]);
    });

    it('rejects credentials without echoing them', () => {
      const problems = problemsOf({
        ...REQUIRED,
        ALLOWED_ORIGINS: 'http://localhost:3001,https://user:fake_secret@app.workaholyx.test',
      });
      expect(problems).toEqual([
        'ALLOWED_ORIGINS entry 2 must be an origin only (no path, query, fragment or credentials)',
      ]);
      expect(problems.join()).not.toContain('fake_secret');
    });
  });

  describe('Google client ID (B1.12, System Design §8.1)', () => {
    it('is required', () => {
      for (const value of [undefined, '  ']) {
        const env: NodeJS.ProcessEnv = { ...REQUIRED, GOOGLE_CLIENT_ID: value };
        expect(problemsOf(env)).toEqual([
          'GOOGLE_CLIENT_ID is required (the OAuth client ID of the web app)',
        ]);
      }
    });

    it('is read trimmed, and rejected with whitespace inside without being echoed', () => {
      expect(
        loadEnvironment({ ...REQUIRED, GOOGLE_CLIENT_ID: ' fake-id.apps.googleusercontent.com ' })
          .googleClientId,
      ).toBe('fake-id.apps.googleusercontent.com');
      const problems = problemsOf({ ...REQUIRED, GOOGLE_CLIENT_ID: 'fake id-with-space' });
      expect(problems).toEqual(['GOOGLE_CLIENT_ID must not contain whitespace']);
      expect(problems.join()).not.toContain('fake id');
    });
  });
});
