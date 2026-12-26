import type { Config } from 'jest';

// Pure logic only; what a person sees is tested in test/browser with Playwright.
const config: Config = {
  displayName: 'web',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/src/**/*.spec.ts'],
  moduleNameMapper: {
    // The contracts package exports its build by default; tests use its source, so none needs a
    // build. Its files import each other with .js extensions.
    '^@workaholyx/contracts$': '<rootDir>/../../packages/contracts/src/index.ts',
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
  transform: { '^.+\\.ts$': ['ts-jest', {}] },
};

export default config;
