import { describe, expect, it } from '@jest/globals';

import { EnvironmentValidationError, loadEnvironment } from './environment.js';

const FAKE_DATABASE_URL = 'postgres://fake_user:fake_password@127.0.0.1:5432/fake_db';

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
    expect(loadEnvironment({ DATABASE_URL: FAKE_DATABASE_URL })).toEqual({
      databaseUrl: FAKE_DATABASE_URL,
      apiHost: '127.0.0.1',
      apiPort: 3000,
      logLevel: 'info',
      trustedProxyAddresses: [],
    });
  });

  it('reads the optional variables when set', () => {
    expect(
      loadEnvironment({
        DATABASE_URL: FAKE_DATABASE_URL,
        API_HOST: '0.0.0.0',
        API_PORT: '4000',
        LOG_LEVEL: 'warn',
        TRUSTED_PROXY_ADDRESSES: ' 10.0.0.2 , ::1,',
      }),
    ).toEqual({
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
    expect(problemsOf({ DATABASE_URL: '   ' })).toEqual([
      'DATABASE_URL is required (a postgres:// or postgresql:// connection URL)',
    ]);
  });

  it('rejects a non-PostgreSQL URL without echoing it', () => {
    const problems = problemsOf({ DATABASE_URL: 'mysql://secret@host/db' });
    expect(problems).toEqual(['DATABASE_URL must start with postgres:// or postgresql://']);
    expect(problems.join()).not.toContain('secret');
  });

  it('reports every problem at once', () => {
    expect(problemsOf({ API_PORT: 'abc' })).toEqual([
      'DATABASE_URL is required (a postgres:// or postgresql:// connection URL)',
      'API_PORT must be an integer between 0 and 65535, got "abc"',
    ]);
    expect(problemsOf({ DATABASE_URL: FAKE_DATABASE_URL, API_PORT: '70000' })).toHaveLength(1);
  });

  it('rejects an unknown log level and a trusted proxy that is not an IP address', () => {
    expect(
      problemsOf({
        DATABASE_URL: FAKE_DATABASE_URL,
        LOG_LEVEL: 'loud',
        TRUSTED_PROXY_ADDRESSES: '10.0.0.2,proxy.internal',
      }),
    ).toEqual([
      'LOG_LEVEL must be one of fatal, error, warn, info, debug, trace, silent, got "loud"',
      'TRUSTED_PROXY_ADDRESSES must list IP addresses, got "proxy.internal"',
    ]);
  });
});
