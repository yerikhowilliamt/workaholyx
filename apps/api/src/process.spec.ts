import { type ChildProcessByStdio, spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from '@jest/globals';

import { testEnvironmentVariables } from './testing/environment.js';

// Runs the built entrypoints (`pnpm test` builds first) as real processes.
const DIST = fileURLToPath(new URL('../dist/', import.meta.url));
const FAKE_DATABASE_URL = 'postgres://fake_user:fake_password@127.0.0.1:5432/fake_db';
const FAKE_S3_BUCKET = 'fake-bucket';
const TIMEOUT_MS = 15_000;

interface Run {
  child: ChildProcessByStdio<null, Readable, Readable>;
  output: () => string;
}

// The readiness file goes to a per-run temp path, never the default location.
const VALID_ENV = {
  DATABASE_URL: FAKE_DATABASE_URL,
  S3_BUCKET_ATTACHMENTS: FAKE_S3_BUCKET,
  WORKER_READINESS_FILE: join(tmpdir(), `workaholyx-process-spec-${String(process.pid)}.json`),
  ...testEnvironmentVariables(),
};

function start(entry: string, env: NodeJS.ProcessEnv): Run {
  const child = spawn(process.execPath, [`${DIST}${entry}`], {
    env: { PATH: process.env.PATH, NO_COLOR: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
  return { child, output: () => output };
}

/** Resolves once `text` appears in the combined output; rejects if the process exits first. */
function waitForOutput(run: Run, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const check = (): void => {
      if (run.output().includes(text)) {
        cleanup();
        resolve();
      }
    };
    const onExit = (): void => {
      cleanup();
      reject(new Error(`process exited before "${text}":\n${run.output()}`));
    };
    const cleanup = (): void => {
      run.child.stdout.off('data', check);
      run.child.stderr.off('data', check);
      run.child.off('exit', onExit);
    };
    run.child.stdout.on('data', check);
    run.child.stderr.on('data', check);
    run.child.on('exit', onExit);
    check();
  });
}

async function stopWithSigterm(run: Run): Promise<{ code: number | null; signal: string | null }> {
  const exited = once(run.child, 'exit') as Promise<[number | null, string | null]>;
  run.child.kill('SIGTERM');
  const [code, signal] = await exited;
  return { code, signal };
}

// Nest's shutdown hooks run the lifecycle hooks, then re-raise the signal, so a
// clean stop ends by SIGTERM (or exit code 0) after the hooks have completed.
function expectCleanStop(result: { code: number | null; signal: string | null }, output: string) {
  expect(output).toContain('Shutdown hooks completed (signal: SIGTERM)');
  expect(result.code === 0 || result.signal === 'SIGTERM').toBe(true);
  expect(output).not.toMatch(/ERROR|Unhandled|Error:/);
}

describe('entrypoints', () => {
  it(
    'API starts, listens and stops cleanly on SIGTERM',
    async () => {
      const run = start('main.js', { ...VALID_ENV, API_PORT: '0' });
      await waitForOutput(run, 'Nest application successfully started');
      expectCleanStop(await stopWithSigterm(run), run.output());
    },
    TIMEOUT_MS,
  );

  it(
    'worker starts without an HTTP listener and stops cleanly on SIGTERM',
    async () => {
      const run = start('worker.js', VALID_ENV);
      await waitForOutput(run, 'Worker started');
      expect(run.output()).not.toContain('NestApplication');
      expectCleanStop(await stopWithSigterm(run), run.output());
    },
    TIMEOUT_MS,
  );

  it.each([
    ['main.js', 'Nest application successfully started'],
    ['worker.js', 'Worker started'],
  ])(
    '%s writes only structured JSON log lines to stdout',
    async (entry, startedMessage) => {
      const run = start(entry, { ...VALID_ENV, API_PORT: '0' });
      let stdout = '';
      run.child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
      await waitForOutput(run, startedMessage);
      await stopWithSigterm(run);

      const lines = stdout.trimEnd().split('\n');
      const entries = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
      for (const logEntry of entries) {
        expect(logEntry).toEqual(
          expect.objectContaining({ level: expect.any(String), time: expect.any(String) }),
        );
      }
      expect(entries.map((logEntry) => logEntry.msg)).toEqual(
        expect.arrayContaining([startedMessage, 'Shutdown hooks completed (signal: SIGTERM)']),
      );
    },
    TIMEOUT_MS,
  );

  it.each(['main.js', 'worker.js'])(
    '%s fails at startup with a clear message when DATABASE_URL is missing',
    async (entry) => {
      const run = start(entry, {});
      const [code] = (await once(run.child, 'exit')) as [number | null];
      expect(code).toBe(1);
      expect(run.output()).toMatch(
        /failed to start\. Invalid environment configuration:\n {2}- DATABASE_URL is required/,
      );
    },
    TIMEOUT_MS,
  );
});
