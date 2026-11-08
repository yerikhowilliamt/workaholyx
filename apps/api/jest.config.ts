import type { Config } from 'jest';

// Loaded by Node's built-in TypeScript type stripping (Jest 30), so no ts-node is needed.
// NestJS 12 is ESM-only: the `test` script sets --experimental-vm-modules so Jest can
// require() it from the CommonJS test code.

// Time limit for every test and hook of the projects that use PostgreSQL. Setting up a database
// clones the migrated template and empties its tables; measured during full parallel runs on the
// Compose stack, one clone took up to 3.4 s and one TRUNCATE of every table up to 4.9 s, so
// Jest's default of 5 s failed hooks and tests that only set up a database. 30 s leaves a wide
// margin over both worst cases together (about 8.3 s). A test that hangs still fails, only
// later; a lock wait that never happens is now reported by the barrier helper's
// waitUntilBlocked (10 s) with its own message. Unit tests keep the 5 s default.
const DATABASE_TEST_TIMEOUT_MS = 30_000;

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
      testTimeout: DATABASE_TEST_TIMEOUT_MS,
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
      testTimeout: DATABASE_TEST_TIMEOUT_MS,
    },
  ],
};

export default config;
