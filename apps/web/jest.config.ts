import type { Config } from 'jest';

// Pure logic only; what a person sees is tested in test/browser with Playwright.
const config: Config = {
  displayName: 'web',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/src/**/*.spec.ts'],
  transform: { '^.+\\.ts$': ['ts-jest', {}] },
};

export default config;
