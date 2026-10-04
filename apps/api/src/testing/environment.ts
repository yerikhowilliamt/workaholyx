// Test-only `Environment` with obviously fake values. Tests that build an app
// from the real modules override the ENVIRONMENT provider with this.
import type { AuthTokenKeySet, Environment } from '../config/environment.js';

/** A fake 33-byte key ("fake-test-only-key-not-a-secret-1"), never used outside tests. */
export const FAKE_TOKEN_KEY_V1 = 'ZmFrZS10ZXN0LW9ubHkta2V5LW5vdC1hLXNlY3JldC0x';
/** A second fake key ("fake-test-only-key-not-a-secret-2"), for rotation tests. */
export const FAKE_TOKEN_KEY_V2 = 'ZmFrZS10ZXN0LW9ubHkta2V5LW5vdC1hLXNlY3JldC0y';

export const FAKE_APP_BASE_URL = 'https://app.workaholyx.test';

/** The one origin the test environment allows (B1.9): the fake web app's own origin. */
export const TEST_ALLOWED_ORIGIN = FAKE_APP_BASE_URL;

/** An obviously fake OAuth client ID: the audience test ID tokens carry (B1.12). */
export const FAKE_GOOGLE_CLIENT_ID =
  'fake-client-id-for-local-development.apps.googleusercontent.com';

/**
 * The B1.4 variables (token keys, link origin, SMTP), B1.9's allowed origins
 * and B1.12's Google client ID with fake values, for
 * tests that pass a raw environment to `loadEnvironment` or to a spawned
 * process. SMTP points at the Compose Mailpit defaults.
 */
export function testEnvironmentVariables(): Record<string, string> {
  return {
    AUTH_TOKEN_KEYS: `1:${FAKE_TOKEN_KEY_V1}`,
    AUTH_TOKEN_CURRENT_KEY_VERSION: '1',
    APP_BASE_URL: FAKE_APP_BASE_URL,
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: '1025',
    MAIL_FROM: 'no-reply@workaholyx.test',
    ALLOWED_ORIGINS: TEST_ALLOWED_ORIGIN,
    GOOGLE_CLIENT_ID: FAKE_GOOGLE_CLIENT_ID,
  };
}

export function testTokenKeys(): AuthTokenKeySet {
  return { currentVersion: 1, keys: new Map([[1, Buffer.from(FAKE_TOKEN_KEY_V1, 'base64url')]]) };
}

export function testEnvironment(overrides: Partial<Environment> = {}): Environment {
  return {
    databaseUrl: 'postgres://fake_user:fake_password@127.0.0.1:5432/fake_db',
    apiHost: '127.0.0.1',
    apiPort: 0,
    logLevel: 'silent',
    trustedProxyAddresses: [],
    storage: {
      bucket: 'fake-bucket',
      endpoint: 'http://127.0.0.1:9',
      region: 'us-east-1',
      forcePathStyle: true,
      credentials: { accessKeyId: 'fake_access_key', secretAccessKey: 'fake_secret_key' },
    },
    workerReadinessFile: '/nonexistent/workaholyx-test-readiness.json',
    authTokenKeys: testTokenKeys(),
    appBaseUrl: FAKE_APP_BASE_URL,
    mail: { smtpHost: '127.0.0.1', smtpPort: 1025, from: 'no-reply@workaholyx.test' },
    allowedOrigins: [TEST_ALLOWED_ORIGIN],
    googleClientId: FAKE_GOOGLE_CLIENT_ID,
    ...overrides,
  };
}
