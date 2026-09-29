import { isIP } from 'node:net';

// Deployment-specific settings read from environment variables. The System
// Design §6.2 values are not here; they live in configured-values.ts.

export interface Environment {
  readonly databaseUrl: string;
  readonly apiHost: string;
  readonly apiPort: number;
  /** Minimum pino level written to the log. */
  readonly logLevel: LogLevel;
  /**
   * Socket addresses of the reverse proxy whose `x-request-id` header is
   * trusted. Empty: the header is ignored and the server creates every ID.
   */
  readonly trustedProxyAddresses: readonly string[];
}

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export class EnvironmentValidationError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid environment configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'EnvironmentValidationError';
  }
}

const DEFAULT_API_HOST = '127.0.0.1';
const DEFAULT_API_PORT = 3000;
const DEFAULT_LOG_LEVEL: LogLevel = 'info';

function isLogLevel(value: string): value is LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(value);
}

function readOptional(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value === undefined || value === '' ? undefined : value;
}

export function loadEnvironment(env: NodeJS.ProcessEnv): Environment {
  const problems: string[] = [];

  const databaseUrl = readOptional(env, 'DATABASE_URL');
  if (databaseUrl === undefined) {
    problems.push('DATABASE_URL is required (a postgres:// or postgresql:// connection URL)');
  } else if (!/^postgres(ql)?:\/\//.test(databaseUrl)) {
    // The value itself is not echoed: it may contain credentials.
    problems.push('DATABASE_URL must start with postgres:// or postgresql://');
  }

  const apiHost = readOptional(env, 'API_HOST') ?? DEFAULT_API_HOST;

  const rawPort = readOptional(env, 'API_PORT');
  const apiPort = rawPort === undefined ? DEFAULT_API_PORT : Number(rawPort);
  if (!Number.isInteger(apiPort) || apiPort < 0 || apiPort > 65_535) {
    problems.push(`API_PORT must be an integer between 0 and 65535, got "${rawPort ?? ''}"`);
  }

  const logLevel = readOptional(env, 'LOG_LEVEL') ?? DEFAULT_LOG_LEVEL;
  if (!isLogLevel(logLevel)) {
    problems.push(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}, got "${logLevel}"`);
  }

  const trustedProxyAddresses = (readOptional(env, 'TRUSTED_PROXY_ADDRESSES') ?? '')
    .split(',')
    .map((address) => address.trim())
    .filter((address) => address !== '');
  for (const address of trustedProxyAddresses) {
    if (isIP(address) === 0) {
      problems.push(`TRUSTED_PROXY_ADDRESSES must list IP addresses, got "${address}"`);
    }
  }

  if (problems.length > 0 || databaseUrl === undefined || !isLogLevel(logLevel)) {
    throw new EnvironmentValidationError(problems);
  }

  return { databaseUrl, apiHost, apiPort, logLevel, trustedProxyAddresses };
}
