import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './test/browser',
  testMatch: '**/*.browser.ts',
  globalSetup: './test/browser/stack.ts',
  forbidOnly: process.env.CI !== undefined,
  // A test that passes only on a second try is a defect.
  retries: 0,
  // One API process with in-memory rate limits serves every test, on a machine that also runs the
  // Compose services.
  workers: 1,
  reporter: 'list',
  // No trace, screenshot or video: they would hold session cookies, and CI output is public.
  use: { trace: 'off', screenshot: 'off', video: 'off' },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
  ],
});
