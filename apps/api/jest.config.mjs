// @ts-check
// Jest projects for the API and worker (native ESM through ts-jest):
// - unit: `*.spec.ts`, no database. process.spec.ts spawns `dist/`, so the
//   `test` script builds first.
// - integration: `*.int-spec.ts` on real PostgreSQL (System Design §9.2). The
//   global setup migrates a template database and clones one database per Jest
//   worker (see src/testing/integration/harness-databases.mjs), and every test
//   starts on an empty database (src/testing/integration/reset-between-tests.ts).

const base = {
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  extensionsToTreatAsEsm: ['.ts'],
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
    // The contracts package is TypeScript source in the workspace; transform it
    // like the API's own files instead of requiring its dist/ build.
    '^@workaholyx/contracts$': '<rootDir>/../../packages/contracts/src/index.ts',
  },
  transform: {
    '^.+\\.ts$': ['ts-jest', { useESM: true, tsconfig: '<rootDir>/tsconfig.json' }],
  },
};

/** @type {import('jest').Config} */
export default {
  projects: [
    { ...base, displayName: 'unit', testMatch: ['**/*.spec.ts'] },
    {
      ...base,
      displayName: 'integration',
      testMatch: ['**/*.int-spec.ts'],
      globalSetup: '<rootDir>/src/testing/integration/global-setup.mjs',
      globalTeardown: '<rootDir>/src/testing/integration/global-teardown.mjs',
      setupFilesAfterEnv: ['<rootDir>/src/testing/integration/reset-between-tests.ts'],
    },
  ],
};
