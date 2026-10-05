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
    },
  ],
};

export default config;
