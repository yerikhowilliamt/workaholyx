import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { isWorkerHealthy, WORKER_READINESS_STALE_MS } from './worker-health.js';

const NOW = Date.parse('2026-09-29T10:00:00.000Z');
const fileAt = (status: string, ageMs: number): string =>
  JSON.stringify({
    status,
    checks: { database: 'up', storage: 'up' },
    checkedAt: new Date(NOW - ageMs).toISOString(),
  });

describe('isWorkerHealthy', () => {
  it.each([
    ['ready and fresh', fileAt('ready', 1_000), true],
    [
      'degraded and fresh (only a degraded-only dependency is down)',
      fileAt('degraded', 1_000),
      true,
    ],
    ['not_ready and fresh', fileAt('not_ready', 1_000), false],
    ['ready but exactly at the stale limit', fileAt('ready', WORKER_READINESS_STALE_MS), true],
    ['ready but one millisecond stale', fileAt('ready', WORKER_READINESS_STALE_MS + 1), false],
    ['ready but dated in the future', fileAt('ready', -60_000), false],
    ['an unknown status', fileAt('fine', 1_000), false],
    ['no checkedAt', JSON.stringify({ status: 'ready', checks: {} }), false],
    ['an unparseable checkedAt', JSON.stringify({ status: 'ready', checkedAt: 'soon' }), false],
    ['not JSON', 'ready', false],
    ['a truncated file', '{"status":"rea', false],
    ['JSON null', 'null', false],
    ['an empty file', '', false],
  ])('%s → %s', (_label, content, expected) => {
    expect(isWorkerHealthy(content, NOW)).toBe(expected);
  });
});

// The healthcheck as the container runs it: a real process, exit code only.
// `pnpm test` builds dist/ first.
const HEALTHCHECK = fileURLToPath(new URL('../../dist/worker-healthcheck.js', import.meta.url));
let directory: string;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'workaholyx-healthcheck-'));
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

function runHealthcheck(file: string) {
  return spawnSync(process.execPath, [HEALTHCHECK], {
    env: { PATH: process.env.PATH, WORKER_READINESS_FILE: file },
    encoding: 'utf8',
  });
}

describe('worker-healthcheck', () => {
  it.each([
    [
      'a fresh ready file',
      () =>
        fileAt('ready', 0).replace(
          /"checkedAt":"[^"]+"/,
          `"checkedAt":"${new Date().toISOString()}"`,
        ),
      0,
    ],
    [
      'a fresh degraded file',
      () =>
        fileAt('degraded', 0).replace(
          /"checkedAt":"[^"]+"/,
          `"checkedAt":"${new Date().toISOString()}"`,
        ),
      0,
    ],
    [
      'a fresh not_ready file',
      () =>
        fileAt('not_ready', 0).replace(
          /"checkedAt":"[^"]+"/,
          `"checkedAt":"${new Date().toISOString()}"`,
        ),
      1,
    ],
    [
      'a stale ready file',
      () => fileAt('ready', 60 * 60_000).replace(/2026-09-29/, '2020-01-01'),
      1,
    ],
    ['a corrupt file', () => 'not json', 1],
  ])('exits with the right code for %s', async (label, content, code) => {
    const file = join(directory, `${label.replaceAll(' ', '-')}.json`);
    await writeFile(file, content());
    const result = runHealthcheck(file);
    expect(result.status).toBe(code);
    expect(result.stdout + result.stderr).toBe('');
  });

  it('exits 1 when the file does not exist', () => {
    const result = runHealthcheck(join(directory, 'missing.json'));
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toBe('');
  });
});
