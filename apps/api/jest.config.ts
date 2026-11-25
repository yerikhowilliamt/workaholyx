import type { Config } from 'jest';

// Loaded by Node's built-in TypeScript type stripping (Jest 30), so no ts-node is needed.
// NestJS 12 is ESM-only: the `test` script sets --experimental-vm-modules so Jest can
// require() it from the CommonJS test code.

// The projects that use PostgreSQL get a 30 s time limit from test/integration/test-timeout.ts,
// which explains the value. Not `testTimeout`: Jest 30 accepts it inside a project, but its test
// runner reads only the root config's value, which would also apply to unit tests (5 s default).

const moduleNameMapper = {
  // The generated Prisma client imports its own .ts files with .js extensions (nodenext).
  '^(\\.{1,2}/.*)\\.js$': '$1',
  // The contracts package exports its build by default; tests use its source, so none needs a build.
  '^@workaholyx/contracts$': '<rootDir>/../../packages/contracts/src/index.ts',
};

const config: Config = {
  projects: [
    {
      displayName: 'unit',
      testEnvironment: 'node',
      testMatch: ['<rootDir>/src/**/*.spec.ts'],
      transform: { '^.+\\.ts$': ['ts-jest', {}] },
      setupFiles: ['reflect-metadata'],
      moduleNameMapper,
    },
    {
      // Real PostgreSQL (Compose stack up, DATABASE_URL set). Global setup migrates a template
      // database once; each worker clones its own from it; global teardown drops them all.
      displayName: 'integration',
      testEnvironment: 'node',
      testMatch: ['<rootDir>/test/integration/**/*.int-spec.ts', '<rootDir>/src/**/*.int-spec.ts'],
      transform: { '^.+\\.ts$': ['ts-jest', {}] },
      setupFiles: ['reflect-metadata'],
      moduleNameMapper,
      globalSetup: '<rootDir>/test/integration/global-setup.ts',
      globalTeardown: '<rootDir>/test/integration/global-teardown.ts',
      setupFilesAfterEnv: ['<rootDir>/test/integration/test-timeout.ts'],
    },
    {
      displayName: 'e2e',
      testEnvironment: 'node',
      testMatch: ['<rootDir>/test/e2e/**/*.e2e-spec.ts'],
      transform: { '^.+\\.ts$': ['ts-jest', {}] },
      setupFiles: ['reflect-metadata'],
      moduleNameMapper,
      globalSetup: '<rootDir>/test/integration/global-setup.ts',
      globalTeardown: '<rootDir>/test/integration/global-teardown.ts',
      setupFilesAfterEnv: ['<rootDir>/test/integration/test-timeout.ts'],
    },
  ],
};

export default config;
