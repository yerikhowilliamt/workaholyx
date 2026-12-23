import type { Config } from 'jest';

// Loaded by Node's built-in TypeScript type stripping (Jest 30), so no ts-node is needed.
// NestJS 12 is ESM-only: the `test` script sets --experimental-vm-modules so Jest can
// require() it from the CommonJS test code.
//
// The `test` script also starts Node with --no-compilation-cache (refused in NODE_OPTIONS; Jest
// passes the parent's flags on to its workers). Without it V8's compilation cache keeps every
// test file's module graph alive through the importModuleDynamically callback Jest attaches,
// about 37 MB per file, so a worker's heap grows with every file it runs.
// shortcut: relies on a V8 flag outside Node's stable options and on Jest 30.5 / Node 24.22
// behaviour; re-check with and without the flag on every Jest or Node upgrade.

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
  // shortcut: on an 8 GB machine running the Compose stack, seven workers showed GC stalls of
  // several seconds while the machine swapped, and one run failed two tests; runs with four were
  // green. With four workers the heaps were paged out too (see workerIdleMemoryLimit). CI's runner
  // gives one worker. Revisit on a machine with more memory.
  maxWorkers: '50%',
  // A worker whose heap ends a test file above this is replaced before its next file. Measured in
  // full runs on the 8 GB machine above (Compose stack up, host memory in swap): without it a
  // worker's heap grew past 1 GB, the OS paged it out, and the worker then stalled for up to 10 s
  // while the heap was read back (the GC in that stall took 0.7 s), long enough for a 2 s
  // transaction start (P2028), the 5 s connection timeout or a 30 s hook to expire. With it, stalls over 2 s fell from 88 to 1 in a run, but that one lasted 5.2 s
  // (a 367 MB heap paged out): the limit makes such stalls rare, it does not rule them out while
  // the host swaps. It also makes Jest use a worker process where it would otherwise run in band.
  workerIdleMemoryLimit: '512MB',
  projects: [
    {
      displayName: 'unit',
      testEnvironment: 'node',
      testMatch: ['<rootDir>/src/**/*.spec.ts', '<rootDir>/load/**/*.spec.ts'],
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
