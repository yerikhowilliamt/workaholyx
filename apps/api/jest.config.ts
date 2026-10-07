import type { Config } from 'jest';

// Loaded by Node's built-in TypeScript type stripping (Jest 30), so no ts-node is needed.
// NestJS 12 is ESM-only: the `test` script sets --experimental-vm-modules so Jest can
// require() it from the CommonJS test code.
const config: Config = {
  projects: [
    {
      displayName: 'unit',
      testEnvironment: 'node',
      testMatch: ['<rootDir>/src/**/*.spec.ts'],
      transform: { '^.+\\.ts$': ['ts-jest', {}] },
      setupFiles: ['reflect-metadata'],
      // The generated Prisma client imports its own .ts files with .js extensions (nodenext).
      moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
    },
    {
      // Real PostgreSQL (Compose stack up, DATABASE_URL set). Global setup migrates a template
      // database once; each worker clones its own from it; global teardown drops them all.
      displayName: 'integration',
      testEnvironment: 'node',
      testMatch: ['<rootDir>/test/integration/**/*.int-spec.ts', '<rootDir>/src/**/*.int-spec.ts'],
      transform: { '^.+\\.ts$': ['ts-jest', {}] },
      setupFiles: ['reflect-metadata'],
      moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
      globalSetup: '<rootDir>/test/integration/global-setup.ts',
      globalTeardown: '<rootDir>/test/integration/global-teardown.ts',
    },
    {
      displayName: 'e2e',
      testEnvironment: 'node',
      testMatch: ['<rootDir>/test/e2e/**/*.e2e-spec.ts'],
      transform: { '^.+\\.ts$': ['ts-jest', {}] },
      setupFiles: ['reflect-metadata'],
      moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
      globalSetup: '<rootDir>/test/integration/global-setup.ts',
      globalTeardown: '<rootDir>/test/integration/global-teardown.ts',
    },
  ],
};

export default config;
