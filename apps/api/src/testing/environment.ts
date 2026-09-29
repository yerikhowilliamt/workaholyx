// Test-only `Environment` with obviously fake values. Tests that build an app
// from the real modules override the ENVIRONMENT provider with this.
import type { Environment } from '../config/environment.js';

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
    ...overrides,
  };
}
