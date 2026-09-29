import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
  /** The S3-compatible attachments bucket (MinIO locally). */
  readonly storage: StorageEnvironment;
  /** File the worker keeps up to date for its container healthcheck (B0.11). */
  readonly workerReadinessFile: string;
}

export interface StorageEnvironment {
  readonly bucket: string;
  /** Absent: AWS S3 for `region`. Set for MinIO or another S3-compatible server. */
  readonly endpoint: string | undefined;
  readonly region: string;
  /** `true` for MinIO (bucket in the path, not the hostname). */
  readonly forcePathStyle: boolean;
  /** Absent: the SDK's default credential chain (an EC2 instance role, System Design §8.2). */
  readonly credentials:
    { readonly accessKeyId: string; readonly secretAccessKey: string } | undefined;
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
const DEFAULT_S3_REGION = 'us-east-1';
const DEFAULT_WORKER_READINESS_FILE = join(tmpdir(), 'workaholyx-worker-readiness.json');

function isLogLevel(value: string): value is LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(value);
}

/** WORKER_READINESS_FILE, or the default path. Also read by the worker healthcheck. */
export function workerReadinessFileFrom(env: NodeJS.ProcessEnv): string {
  return readOptional(env, 'WORKER_READINESS_FILE') ?? DEFAULT_WORKER_READINESS_FILE;
}

function parseBoolean(value: string | undefined): boolean | undefined {
  if (value === undefined) return false;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
}

function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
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

  const bucket = readOptional(env, 'S3_BUCKET_ATTACHMENTS');
  if (bucket === undefined) {
    problems.push('S3_BUCKET_ATTACHMENTS is required (the attachments bucket name)');
  }

  const endpoint = readOptional(env, 'S3_ENDPOINT');
  if (endpoint !== undefined && !isHttpUrl(endpoint)) {
    // The value itself is not echoed: a URL may carry credentials.
    problems.push('S3_ENDPOINT must be an http:// or https:// URL');
  }

  const region = readOptional(env, 'S3_REGION') ?? DEFAULT_S3_REGION;

  const rawForcePathStyle = readOptional(env, 'S3_FORCE_PATH_STYLE');
  const forcePathStyle = parseBoolean(rawForcePathStyle);
  if (forcePathStyle === undefined) {
    problems.push(`S3_FORCE_PATH_STYLE must be true or false, got "${rawForcePathStyle ?? ''}"`);
  }

  const accessKeyId = readOptional(env, 'S3_ACCESS_KEY_ID');
  const secretAccessKey = readOptional(env, 'S3_SECRET_ACCESS_KEY');
  if ((accessKeyId === undefined) !== (secretAccessKey === undefined)) {
    problems.push('S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY must be set together or not at all');
  }

  const workerReadinessFile = workerReadinessFileFrom(env);

  if (
    problems.length > 0 ||
    databaseUrl === undefined ||
    bucket === undefined ||
    forcePathStyle === undefined ||
    !isLogLevel(logLevel)
  ) {
    throw new EnvironmentValidationError(problems);
  }

  return {
    databaseUrl,
    apiHost,
    apiPort,
    logLevel,
    trustedProxyAddresses,
    storage: {
      bucket,
      endpoint,
      region,
      forcePathStyle,
      credentials:
        accessKeyId === undefined || secretAccessKey === undefined
          ? undefined
          : { accessKeyId, secretAccessKey },
    },
    workerReadinessFile,
  };
}
