import { createSecretKey, type KeyObject } from 'node:crypto';
import { isIP, SocketAddress } from 'node:net';
import { Global, Module } from '@nestjs/common';
import { z } from 'zod';
import { StartupError } from '../logging/logger.module';
import { CONFIGURED_VALUES, type ConfiguredValues } from './configured-values';

// Hosts a browser treats as local, so plain http is acceptable for PUBLIC_ORIGIN.
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
// One written form per version: no sign, no leading zero.
const TOKEN_KEY_VERSION = /^[1-9][0-9]{0,4}$/;
// The token row stores the version in a smallint column.
const MAX_TOKEN_KEY_VERSION = 32_767;
const MIN_TOKEN_KEY_BYTES = 32;
// The HMAC-SHA256 block size; a longer key is hashed first (RFC 2104) and adds nothing.
const MAX_TOKEN_KEY_BYTES = 64;
const GOOGLE_CLIENT_ID = /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/;

/** One emailed-token derivation key. A KeyObject never prints or serializes its bytes. */
export interface TokenKey {
  readonly version: number;
  readonly key: KeyObject;
}

/**
 * The problem with a PUBLIC_ORIGIN value, if any. The value must already be its own origin,
 * because the origin check compares the Origin header with it exactly.
 */
function originProblem(value: string): string | undefined {
  const url = URL.parse(value);
  if (url === null) return 'is not a URL';
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return 'must use https, or http for a loopback host';
  }
  if (url.origin !== value) {
    return 'must be an origin only: scheme, lower-case host and optional non-default port, nothing else';
  }
  if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) {
    return 'must use https unless the host is localhost, 127.0.0.1 or [::1]';
  }
  return undefined;
}

/**
 * Splits EMAILED_TOKEN_KEYS (`<version>:<base64url key>`, comma-separated) into keys ordered
 * from the highest version, which is current. A problem names the entry's position, never
 * its version or key text.
 */
function parseTokenKeys(value: string): { keys: TokenKey[]; problems: string[] } {
  // Each accepted version with the label of the entry that named it.
  const labels = new Map<number, string>();
  const keys: TokenKey[] = [];
  const problems: string[] = [];
  value.split(',').forEach((raw, index) => {
    const entry = raw.trim();
    const label = `entry ${String(index + 1)}`;
    const separator = entry.indexOf(':');
    const versionText = entry.slice(0, separator);
    const keyText = entry.slice(separator + 1);
    const version = Number(versionText);
    // Node skips invalid characters when decoding, so only a lossless round trip proves the text.
    const bytes = Buffer.from(keyText, 'base64url');
    if (entry === '') {
      problems.push(`${label} is empty`);
    } else if (separator === -1) {
      problems.push(`${label} has no version`);
    } else if (!TOKEN_KEY_VERSION.test(versionText) || version > MAX_TOKEN_KEY_VERSION) {
      problems.push(`${label} has an invalid version: 1 to 32767, no sign or leading zero`);
    } else if (keyText === '' || bytes.toString('base64url') !== keyText) {
      problems.push(`${label} key is not unpadded base64url`);
    } else if (bytes.length < MIN_TOKEN_KEY_BYTES) {
      problems.push(`${label} key is shorter than 32 bytes`);
    } else if (bytes.length > MAX_TOKEN_KEY_BYTES) {
      problems.push(`${label} key is longer than 64 bytes`);
    } else {
      const earlier = labels.get(version);
      if (earlier === undefined) {
        labels.set(version, label);
        keys.push(Object.freeze({ version, key: createSecretKey(bytes) }));
      } else {
        problems.push(`${label} repeats the version of ${earlier}`);
      }
    }
  });
  keys.sort((a, b) => b.version - a.version);
  return { keys, problems };
}

/**
 * A URL hostname that names this machine. `redis:` is not a special scheme, so the URL parser
 * neither lower-cases its host nor rewrites short IPv4 forms (`127.1`): those are refused, as is
 * an IPv4-mapped IPv6 address, which the parser writes in hex.
 */
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host === '[::1]' || (isIP(host) === 4 && host.startsWith('127.'));
}

/** Whether `text` is valid percent-encoding: a "%" that starts no escape is not. */
function decodes(text = ''): boolean {
  try {
    decodeURIComponent(text);
    return true;
  } catch {
    return false;
  }
}

// Variables that are set together or not at all; an empty value counts as absent.
const PAIRED_VARIABLES = [
  ['S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'],
  ['SMTP_URL', 'MAIL_FROM'],
] as const;

/** For each pair with one variable set, the other one and why it is needed. */
function pairIssues(
  values: Readonly<Record<string, unknown>>,
): { name: string; message: string }[] {
  const set = (name: string): boolean => values[name] !== undefined && values[name] !== '';
  return PAIRED_VARIABLES.flatMap(([first, second]): { name: string; message: string }[] => {
    if (set(first) && !set(second))
      return [{ name: second, message: `must be set together with ${first}` }];
    if (set(second) && !set(first))
      return [{ name: first, message: `must be set together with ${second}` }];
    return [];
  });
}

/** An optional variable written empty (`NAME=` in an env file) counts as absent. */
function optional<T extends z.ZodType>(schema: T) {
  return z.preprocess((value) => (value === '' ? undefined : value), schema.optional());
}

const MAPPED_IPV4_PREFIX = '::ffff:';

/** The form Node gives a TCP peer's address, which the request ID middleware compares exactly. */
function peerForm(address: string, family: number): string {
  // isIP accepts IPv4 only in plain dotted-decimal form, which is already the peer form.
  if (family === 4) return address;
  // The conversion behind remoteAddress: lower case, longest zero run compressed.
  const ipv6 = new SocketAddress({ address, family: 'ipv6' }).address;
  // The middleware treats `::ffff:a.b.c.d` and `a.b.c.d` as one peer; keep the IPv4 form.
  const mapped = ipv6.startsWith(MAPPED_IPV4_PREFIX) ? ipv6.slice(MAPPED_IPV4_PREFIX.length) : '';
  return isIP(mapped) === 4 ? mapped : ipv6;
}

/**
 * Splits TRUSTED_PROXY_ADDRESSES into peer-form addresses. An entry that is empty, not an IP
 * address, has a zone ID, is an IPv4-compatible IPv6 address or repeats an earlier one is a
 * problem; a problem names the entry's position, never its text.
 */
function parseProxyAddresses(value: string): { addresses: string[]; problems: string[] } {
  // Each accepted address with the label of the entry that named it first.
  const labels = new Map<string, string>();
  const problems: string[] = [];
  if (value.trim() !== '') {
    value.split(',').forEach((raw, index) => {
      const entry = raw.trim();
      const label = `entry ${String(index + 1)}`;
      const family = isIP(entry);
      if (entry === '') {
        problems.push(`${label} is empty`);
      } else if (family === 0) {
        problems.push(`${label} is not an IP address`);
      } else if (entry.includes('%')) {
        // SocketAddress would drop the zone, while Node reports a link-local peer with it.
        problems.push(`${label} has a zone ID`);
      } else {
        const address = peerForm(entry, family);
        const earlier = labels.get(address);
        if (isIP(address) === 6 && address.includes('.')) {
          // Node writes the deprecated `::/96` range as `::a.b.c.d`, which Express's
          // `trust proxy` setting rejects when the API starts.
          problems.push(`${label} is an IPv4-compatible IPv6 address`);
        } else if (earlier === undefined) labels.set(address, label);
        else problems.push(`${label} repeats ${earlier}`);
      }
    });
  }
  return { addresses: [...labels.keys()], problems };
}

// Deployment-specific settings only. A System Design §6.2 value never belongs here, because
// changing one needs the project owner's approval; those live in configured-values.ts.
const environmentSchema = z
  .object({
    PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    S3_REGION: z.string().min(1),
    S3_BUCKET_ATTACHMENTS: z.string().min(1),
    // The versioned bucket with Object Lock that holds the journals and backups (System Design
    // §5.4.1). Required: no purge may run without a place to write its journal entry.
    S3_BUCKET_OPERATIONS: z.string().min(1),
    // Absent in deployed environments, which use the provider's default endpoint.
    S3_ENDPOINT: z.url({ protocol: /^https?$/ }).optional(),
    S3_FORCE_PATH_STYLE: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    // Locally the MinIO credentials; deployed environments use role credentials and set neither.
    S3_ACCESS_KEY_ID: z.string().min(1).optional(),
    S3_SECRET_ACCESS_KEY: z.string().min(1).optional(),
    // Reverse proxies the API trusts: they decide req.ip (the client address the rate limits
    // key on) and whose X-Request-Id is adopted. Empty trusts no proxy.
    TRUSTED_PROXY_ADDRESSES: z
      .string()
      .default('')
      .transform((value, context) => {
        const { addresses, problems } = parseProxyAddresses(value);
        for (const message of problems) context.addIssue({ code: 'custom', message });
        return Object.freeze(addresses);
      }),
    // Origin of the web app: email links and the origin check use it.
    PUBLIC_ORIGIN: z.string().superRefine((value, context) => {
      const problem = originProblem(value);
      if (problem !== undefined) context.addIssue({ code: 'custom', message: problem });
    }),
    // Emailed token derivation keys (System Design §6.2); older versions stay until their tokens expire.
    EMAILED_TOKEN_KEYS: z.string().transform((value, context) => {
      const { keys, problems } = parseTokenKeys(value);
      for (const message of problems) context.addIssue({ code: 'custom', message });
      // keys is empty only when there are problems, and then the parse fails.
      return Object.freeze({ currentVersion: keys[0]?.version ?? 0, keys: Object.freeze(keys) });
    }),
    // Absent: the Google routes answer 404.
    GOOGLE_CLIENT_ID: optional(
      z.string().regex(GOOGLE_CLIENT_ID, { message: 'must be a Google web client ID' }),
    ),
    // Absent: the worker sends no email and SEND_EMAIL jobs wait. May hold credentials.
    SMTP_URL: optional(
      z
        .url({ protocol: /^smtps?$/ })
        .refine((value) => URL.parse(value)?.hostname !== '', { message: 'must name a host' })
        // The worker percent-decodes the user name and the password, so both must decode.
        .refine(
          (value) => {
            const url = URL.parse(value);
            return decodes(url?.username) && decodes(url?.password);
          },
          { message: 'credentials must be percent-encoded' },
        ),
    ),
    MAIL_FROM: optional(z.email()),
    // Absent: one process with the in-memory realtime adapter. May hold credentials.
    REDIS_URL: optional(
      z
        .url({ protocol: /^rediss?$/ })
        .refine((value) => URL.parse(value)?.hostname !== '', { message: 'must name a host' })
        // Any client of the adapter's Redis can read every socket's handshake headers and forge
        // signals, so a URL for another machine must carry a password. That proves only that one
        // is written: a Redis without requirepass or an ACL accepts any password the client sends
        // (HELLO 3 AUTH), so the Redis itself must require it.
        .refine(
          (value) => {
            const url = URL.parse(value);
            return url?.password !== '' || isLoopbackHost(url.hostname);
          },
          { message: 'must hold a password unless the host is localhost, 127.0.0.0/8 or [::1]' },
        )
        // The Redis client percent-decodes the credentials and reads the path as a database number,
        // and throws on either without naming the variable; refuse both here instead.
        .refine(
          (value) => {
            const url = URL.parse(value);
            return decodes(url?.username) && decodes(url?.password);
          },
          { message: 'credentials must be percent-encoded' },
        )
        .refine((value) => /^(\/\d*)?$/.test(URL.parse(value)?.pathname ?? ''), {
          message: 'path must be empty or a database number',
        }),
    ),
  })
  .superRefine((env, context) => {
    for (const { name, message } of pairIssues(env)) {
      context.addIssue({ code: 'custom', path: [name], message });
    }
  })
  .transform((env) => ({
    port: env.PORT,
    databaseUrl: env.DATABASE_URL,
    s3: Object.freeze({
      region: env.S3_REGION,
      bucket: env.S3_BUCKET_ATTACHMENTS,
      operationsBucket: env.S3_BUCKET_OPERATIONS,
      endpoint: env.S3_ENDPOINT,
      forcePathStyle: env.S3_FORCE_PATH_STYLE,
      credentials:
        env.S3_ACCESS_KEY_ID !== undefined && env.S3_SECRET_ACCESS_KEY !== undefined
          ? Object.freeze({
              accessKeyId: env.S3_ACCESS_KEY_ID,
              secretAccessKey: env.S3_SECRET_ACCESS_KEY,
            })
          : undefined,
    }),
    trustedProxyAddresses: env.TRUSTED_PROXY_ADDRESSES,
    publicOrigin: env.PUBLIC_ORIGIN,
    emailedTokenKeys: env.EMAILED_TOKEN_KEYS,
    googleClientId: env.GOOGLE_CLIENT_ID,
    email:
      env.SMTP_URL !== undefined && env.MAIL_FROM !== undefined
        ? Object.freeze({ smtpUrl: env.SMTP_URL, from: env.MAIL_FROM })
        : undefined,
    redisUrl: env.REDIS_URL,
  }));

export type Environment = Readonly<z.output<typeof environmentSchema>>;

/**
 * Validates the process environment. The error names each failing variable but never
 * includes its value, because values such as DATABASE_URL carry credentials.
 */
export function parseEnvironment(source: NodeJS.ProcessEnv): Environment {
  const result = environmentSchema.safeParse(source);
  if (!result.success) {
    // Zod skips the object-level pair check once a variable fails its own check, so the pairs
    // are checked again on the raw values: one start names every failing variable.
    const issues = [
      ...result.error.issues.map((issue) => ({
        name: issue.path.join('.'),
        message: issue.message,
      })),
      ...pairIssues(source),
    ];
    const problems = [
      ...new Set(
        issues.map(({ name, message }) =>
          source[name] === undefined ? `${name} (missing)` : `${name} (invalid: ${message})`,
        ),
      ),
    ];
    throw new StartupError(`Invalid environment: ${problems.join('; ')}`);
  }
  return Object.freeze(result.data);
}

/** The single injectable configuration: validated environment plus §6.2 values. */
export class AppConfig {
  constructor(
    readonly env: Environment,
    readonly values: ConfiguredValues,
  ) {}
}

// Global, so every module (API and worker) injects AppConfig without importing this module.
// Tests change values by overriding the AppConfig provider, never through the environment.
@Global()
@Module({
  providers: [
    {
      provide: AppConfig,
      useFactory: (): AppConfig => new AppConfig(parseEnvironment(process.env), CONFIGURED_VALUES),
    },
  ],
  exports: [AppConfig],
})
export class ConfigModule {}
