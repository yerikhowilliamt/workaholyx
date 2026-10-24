import { isIP, SocketAddress } from 'node:net';
import { Global, Module } from '@nestjs/common';
import { z } from 'zod';
import { CONFIGURED_VALUES, type ConfiguredValues } from './configured-values';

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
 * address, has a zone ID or repeats an earlier one is a problem; a problem names the entry's
 * position, never its text.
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
        if (earlier === undefined) labels.set(address, label);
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
    // Absent in deployed environments, which use the provider's default endpoint.
    S3_ENDPOINT: z.url({ protocol: /^https?$/ }).optional(),
    S3_FORCE_PATH_STYLE: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    // Locally the MinIO credentials; deployed environments use role credentials and set neither.
    S3_ACCESS_KEY_ID: z.string().min(1).optional(),
    S3_SECRET_ACCESS_KEY: z.string().min(1).optional(),
    // Reverse proxies whose X-Request-Id the API adopts. Empty trusts no incoming header.
    TRUSTED_PROXY_ADDRESSES: z
      .string()
      .default('')
      .transform((value, context) => {
        const { addresses, problems } = parseProxyAddresses(value);
        for (const message of problems) context.addIssue({ code: 'custom', message });
        return Object.freeze(addresses);
      }),
  })
  .superRefine((env, context) => {
    if (env.S3_ACCESS_KEY_ID !== undefined && env.S3_SECRET_ACCESS_KEY === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['S3_SECRET_ACCESS_KEY'],
        message: 'must be set together with S3_ACCESS_KEY_ID',
      });
    }
    if (env.S3_SECRET_ACCESS_KEY !== undefined && env.S3_ACCESS_KEY_ID === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['S3_ACCESS_KEY_ID'],
        message: 'must be set together with S3_SECRET_ACCESS_KEY',
      });
    }
  })
  .transform((env) => ({
    port: env.PORT,
    databaseUrl: env.DATABASE_URL,
    s3: Object.freeze({
      region: env.S3_REGION,
      bucket: env.S3_BUCKET_ATTACHMENTS,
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
  }));

export type Environment = Readonly<z.output<typeof environmentSchema>>;

/**
 * Validates the process environment. The error names each failing variable but never
 * includes its value, because values such as DATABASE_URL carry credentials.
 */
export function parseEnvironment(source: NodeJS.ProcessEnv): Environment {
  const result = environmentSchema.safeParse(source);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => {
      const name = issue.path.join('.');
      return source[name] === undefined
        ? `${name} (missing)`
        : `${name} (invalid: ${issue.message})`;
    });
    throw new Error(`Invalid environment: ${problems.join('; ')}`);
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
