import { Global, Module } from '@nestjs/common';
import { z } from 'zod';
import { CONFIGURED_VALUES, type ConfiguredValues } from './configured-values';

// Deployment-specific settings only. A System Design §6.2 value never belongs here, because
// changing one needs the project owner's approval; those live in configured-values.ts.
const environmentSchema = z
  .object({
    PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  })
  .transform((env) => ({ port: env.PORT, databaseUrl: env.DATABASE_URL }));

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
