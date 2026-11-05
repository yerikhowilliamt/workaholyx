import type { Config } from 'jest';

// Loaded by Node's built-in TypeScript type stripping (Jest 30), so no ts-node is needed.
const config: Config = {
  displayName: 'contracts',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/src/**/*.spec.ts'],
  transform: { '^.+\\.ts$': ['ts-jest', {}] },
  // The source imports its own .ts files with .js extensions (nodenext).
  moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
};

export default config;
