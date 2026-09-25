// Deployment-specific settings read from environment variables. The System
// Design §6.2 values are not here; they live in configured-values.ts.

export interface Environment {
  readonly databaseUrl: string;
  readonly apiHost: string;
  readonly apiPort: number;
}

export class EnvironmentValidationError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid environment configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'EnvironmentValidationError';
  }
}

const DEFAULT_API_HOST = '127.0.0.1';
const DEFAULT_API_PORT = 3000;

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

  if (problems.length > 0 || databaseUrl === undefined) {
    throw new EnvironmentValidationError(problems);
  }

  return { databaseUrl, apiHost, apiPort };
}
