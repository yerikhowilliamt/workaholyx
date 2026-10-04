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
  /**
   * The emailed-token derivation keys K[v] (System Design §6.2, D-21). Only the
   * API and the worker have them; never logged (the key name contains "token",
   * so redaction covers it) and never placed in a job payload.
   */
  readonly authTokenKeys: AuthTokenKeySet;
  /** Public origin of the web app, without a trailing slash; links in emails start with it. */
  readonly appBaseUrl: string;
  /** Outgoing email over SMTP (Mailpit locally; the production provider is chosen in FV). */
  readonly mail: MailEnvironment;
  /**
   * Origins whose state-changing requests the API accepts (B1.9, System Design
   * §8.1), each serialized as `scheme://host[:port]`. Never empty.
   */
  readonly allowedOrigins: readonly string[];
  /**
   * The OAuth client ID of the web app (B1.12): the only audience a Google ID
   * token may carry (System Design §8.1). Not a secret, but never echoed in a
   * validation message either. Locally an obviously fake value; the real one
   * comes from the user's Google Cloud project.
   */
  readonly googleClientId: string;
}

export interface AuthTokenKeySet {
  /** The version new tokens are derived with; always present in `keys`. */
  readonly currentVersion: number;
  /** Every version still accepted: old versions stay until their tokens expire. */
  readonly keys: ReadonlyMap<number, Buffer>;
}

export interface MailEnvironment {
  readonly smtpHost: string;
  readonly smtpPort: number;
  /** Sender address. */
  readonly from: string;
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

/** A key must carry at least the HMAC-SHA256 output size of entropy. */
export const MIN_TOKEN_KEY_BYTES = 32;
const MAX_TOKEN_KEY_VERSION = 32_767; // auth_tokens.token_key_version is smallint
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const EMAIL_ADDRESS = /^[^\s@<>",]+@[^\s@<>",]+\.[^\s@<>",]+$/;

function parseKeyVersion(text: string): number | undefined {
  if (!/^[0-9]{1,5}$/.test(text)) return undefined;
  const version = Number(text);
  return version >= 1 && version <= MAX_TOKEN_KEY_VERSION ? version : undefined;
}

/**
 * AUTH_TOKEN_KEYS is `<version>:<base64url key>` entries separated by commas.
 * Problems name the variable and the entry position or version, never key
 * material.
 */
function parseTokenKeys(env: NodeJS.ProcessEnv, problems: string[]): AuthTokenKeySet | undefined {
  const rawKeys = readOptional(env, 'AUTH_TOKEN_KEYS');
  const rawCurrent = readOptional(env, 'AUTH_TOKEN_CURRENT_KEY_VERSION');
  const before = problems.length;
  const keys = new Map<number, Buffer>();
  if (rawKeys === undefined) {
    problems.push(
      'AUTH_TOKEN_KEYS is required (comma-separated <version>:<base64url key> entries)',
    );
  } else {
    rawKeys.split(',').forEach((entry, index) => {
      const position = String(index + 1);
      const separator = entry.indexOf(':');
      const version = separator > 0 ? parseKeyVersion(entry.slice(0, separator).trim()) : undefined;
      const encoded = separator > 0 ? entry.slice(separator + 1).trim() : '';
      if (version === undefined) {
        problems.push(
          `AUTH_TOKEN_KEYS entry ${position} must start with a version from 1 to ${String(MAX_TOKEN_KEY_VERSION)} and a colon`,
        );
      } else if (!BASE64URL.test(encoded)) {
        problems.push(`AUTH_TOKEN_KEYS version ${String(version)} must be base64url-encoded`);
      } else if (Buffer.from(encoded, 'base64url').length < MIN_TOKEN_KEY_BYTES) {
        problems.push(
          `AUTH_TOKEN_KEYS version ${String(version)} must decode to at least ${String(MIN_TOKEN_KEY_BYTES)} bytes`,
        );
      } else if (keys.has(version)) {
        problems.push(`AUTH_TOKEN_KEYS lists version ${String(version)} more than once`);
      } else {
        keys.set(version, Buffer.from(encoded, 'base64url'));
      }
    });
  }
  const currentVersion = rawCurrent === undefined ? undefined : parseKeyVersion(rawCurrent);
  if (rawCurrent === undefined) {
    problems.push('AUTH_TOKEN_CURRENT_KEY_VERSION is required (the version new tokens use)');
  } else if (currentVersion === undefined) {
    problems.push(
      `AUTH_TOKEN_CURRENT_KEY_VERSION must be an integer from 1 to ${String(MAX_TOKEN_KEY_VERSION)}`,
    );
  } else if (rawKeys !== undefined && !keys.has(currentVersion)) {
    problems.push(
      `AUTH_TOKEN_CURRENT_KEY_VERSION ${String(currentVersion)} has no valid key in AUTH_TOKEN_KEYS`,
    );
  }
  if (problems.length > before || currentVersion === undefined) return undefined;
  return { currentVersion, keys };
}

function parseAppBaseUrl(env: NodeJS.ProcessEnv, problems: string[]): string | undefined {
  const raw = readOptional(env, 'APP_BASE_URL');
  if (raw === undefined) {
    problems.push('APP_BASE_URL is required (the public origin used in email links)');
    return undefined;
  }
  // The value itself is not echoed: a URL may carry credentials.
  if (!isHttpUrl(raw)) {
    problems.push('APP_BASE_URL must be an http:// or https:// URL');
    return undefined;
  }
  const url = new URL(raw);
  if (url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') {
    problems.push('APP_BASE_URL must not contain credentials, a query or a fragment');
    return undefined;
  }
  return url.toString().replace(/\/+$/, '');
}

function parseMail(env: NodeJS.ProcessEnv, problems: string[]): MailEnvironment | undefined {
  const before = problems.length;
  const smtpHost = readOptional(env, 'SMTP_HOST');
  if (smtpHost === undefined) problems.push('SMTP_HOST is required');
  const rawPort = readOptional(env, 'SMTP_PORT');
  const smtpPort = rawPort === undefined ? Number.NaN : Number(rawPort);
  if (rawPort === undefined) {
    problems.push('SMTP_PORT is required');
  } else if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65_535) {
    problems.push(`SMTP_PORT must be an integer between 1 and 65535, got "${rawPort}"`);
  }
  const from = readOptional(env, 'MAIL_FROM');
  if (from === undefined) {
    problems.push('MAIL_FROM is required (the sender address)');
  } else if (!EMAIL_ADDRESS.test(from)) {
    problems.push('MAIL_FROM must be a plain email address');
  }
  if (problems.length > before || smtpHost === undefined || from === undefined) return undefined;
  return { smtpHost, smtpPort, from };
}

/**
 * ALLOWED_ORIGINS is a comma-separated list of http(s) origins: no path, query,
 * fragment, credentials or wildcard, and never `null`. Each is stored in the
 * serialized form browsers send in `Origin` (lowercase, default port omitted).
 */
function parseAllowedOrigins(env: NodeJS.ProcessEnv, problems: string[]): string[] | undefined {
  const raw = readOptional(env, 'ALLOWED_ORIGINS');
  if (raw === undefined) {
    problems.push('ALLOWED_ORIGINS is required (comma-separated origins of the web app)');
    return undefined;
  }
  const before = problems.length;
  const origins: string[] = [];
  raw.split(',').forEach((entry, index) => {
    const position = String(index + 1);
    const value = entry.trim();
    if (value.includes('*') || !isHttpUrl(value)) {
      problems.push(`ALLOWED_ORIGINS entry ${position} must be an http:// or https:// origin`);
      return;
    }
    const url = new URL(value);
    if (
      url.pathname !== '/' ||
      url.search !== '' ||
      url.hash !== '' ||
      url.username !== '' ||
      url.password !== '' ||
      value.endsWith('?') ||
      value.endsWith('#')
    ) {
      problems.push(
        `ALLOWED_ORIGINS entry ${position} must be an origin only (no path, query, fragment or credentials)`,
      );
      return;
    }
    if (!origins.includes(url.origin)) origins.push(url.origin);
  });
  return problems.length > before ? undefined : origins;
}

/**
 * GOOGLE_CLIENT_ID is required: without it no Google sign-in could ever be
 * verified, and failing at startup is clearer than refusing every attempt.
 */
function parseGoogleClientId(env: NodeJS.ProcessEnv, problems: string[]): string | undefined {
  const value = readOptional(env, 'GOOGLE_CLIENT_ID');
  if (value === undefined) {
    problems.push('GOOGLE_CLIENT_ID is required (the OAuth client ID of the web app)');
    return undefined;
  }
  if (/\s/.test(value)) {
    problems.push('GOOGLE_CLIENT_ID must not contain whitespace');
    return undefined;
  }
  return value;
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
  const authTokenKeys = parseTokenKeys(env, problems);
  const appBaseUrl = parseAppBaseUrl(env, problems);
  const mail = parseMail(env, problems);
  const allowedOrigins = parseAllowedOrigins(env, problems);
  const googleClientId = parseGoogleClientId(env, problems);

  if (
    problems.length > 0 ||
    databaseUrl === undefined ||
    bucket === undefined ||
    forcePathStyle === undefined ||
    !isLogLevel(logLevel) ||
    authTokenKeys === undefined ||
    appBaseUrl === undefined ||
    mail === undefined ||
    allowedOrigins === undefined ||
    googleClientId === undefined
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
    authTokenKeys,
    appBaseUrl,
    mail,
    allowedOrigins,
    googleClientId,
  };
}
