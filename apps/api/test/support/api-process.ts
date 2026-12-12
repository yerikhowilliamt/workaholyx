// The built API as a second, separate process, for the clauses of System Design §9.2 that name
// "another API process" (V-04, V-17). It is the production entry point (dist/main.js) with no
// test module, no test logger and a rate limiter on the real clock; it shares only the database.
// Its connections carry API_PROCESS_APPLICATION_NAME, so a test can tell its backends from this
// process's ones in pg_stat_activity.
//
// Keep the start as a promise: a hook that times out leaves it running, and afterAll must still
// stop a process that started late, but must not hide a start that failed.
//
//   beforeAll(async () => {
//     starting = buildApi().then(() => startApiProcess(testDb().url)); // can take a minute
//     child = await starting;
//   }, BUILD_AND_START_TIMEOUT_MS);
//   afterAll(async () => {
//     const started = await starting?.catch(() => undefined);
//     if (started !== undefined) expect(await started.stop()).toBe(0);
//   }, BUILD_AND_START_TIMEOUT_MS);
//   await request(child.url).post(`/operations/${id}/reconcile`).set('Cookie', cookie(token));
//
// `env` adds or removes variables of the child (a `REDIS_URL` for the cross-process specs of
// realtime); `kill()` ends it without a chance to clean up, as a crash does.
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { PUBLIC_ORIGIN } from './accounts-app';

const API_DIR = path.resolve(__dirname, '../..');
const LOOPBACK = '127.0.0.1';
const READY_TIMEOUT_MS = 30_000;

/** The `application_name` of every database connection of the API process. */
export const API_PROCESS_APPLICATION_NAME = 'workaholyx-api-process';
/**
 * The time limit of the hook that builds and starts it. On the workstation the build script took
 * 77 s under a load average of 19 and about 3 s when idle.
 */
export const BUILD_AND_START_TIMEOUT_MS = 180_000;

/**
 * Runs the API's own build script (the contracts package first), so the process never starts
 * from a stale build. Throws with pnpm's output if the script fails; `script` exists so that a
 * test can make it fail.
 */
export async function buildApi(script = 'build'): Promise<void> {
  try {
    await promisify(execFile)('pnpm', ['run', script], { cwd: API_DIR });
  } catch (error: unknown) {
    // tsc and pnpm print their diagnostics on stdout, which the error's message leaves out.
    const { stdout = '', stderr = '' } = error as { stdout?: string; stderr?: string };
    throw new Error(`The API build failed:\n${stdout}${stderr}`, { cause: error });
  }
}

export interface ApiProcess {
  /** The base URL of its HTTP listener, on the loopback address. */
  readonly url: string;
  /** Sends SIGTERM and resolves with the exit code once the process has ended. */
  stop(): Promise<number | null>;
  /** Sends SIGKILL and resolves once the process has ended. */
  kill(): Promise<void>;
  /** Everything the process has written to stdout and stderr so far. */
  output(): string;
}

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, LOOPBACK);
  await once(server, 'listening');
  const address = server.address();
  server.close();
  if (address === null || typeof address === 'string') throw new Error('No port was assigned.');
  return address.port;
}

/**
 * Starts `node dist/main.js` on `databaseUrl` and a free port and resolves once
 * `/health/ready` answers 200. Throws, with the process's output, if it exits first or is not
 * ready within 30 s.
 */
export async function startApiProcess(
  databaseUrl: string,
  env: Record<string, string | undefined> = {},
): Promise<ApiProcess> {
  const database = new URL(databaseUrl);
  database.searchParams.set('application_name', API_PROCESS_APPLICATION_NAME);
  const port = await freePort();
  const output: string[] = [];
  const child: ChildProcess = spawn(process.execPath, ['dist/main.js'], {
    cwd: API_DIR,
    env: {
      ...process.env,
      // Jest's flag is not the application's, and NODE_ENV=test silences its logger.
      NODE_OPTIONS: undefined,
      NODE_ENV: undefined,
      DATABASE_URL: database.toString(),
      PORT: String(port),
      PUBLIC_ORIGIN,
      GOOGLE_CLIENT_ID: undefined,
      REDIS_URL: undefined,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (chunk: Buffer) => output.push(chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => output.push(chunk.toString()));
  const exited = once(child, 'exit');
  const url = `http://${LOOPBACK}:${String(port)}`;

  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    if (child.exitCode !== null) {
      throw new Error(`The API process exited with ${String(child.exitCode)}:\n${output.join('')}`);
    }
    const status = await fetch(`${url}/health/ready`).then(
      (response) => response.status,
      () => 0,
    );
    if (status === 200) break;
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      throw new Error(`The API process was not ready within 30 s:\n${output.join('')}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  return {
    url,
    output: () => output.join(''),
    async kill() {
      if (child.exitCode === null) child.kill('SIGKILL');
      await exited;
    },
    async stop() {
      if (child.exitCode === null) child.kill('SIGTERM');
      await exited;
      return child.exitCode;
    },
  };
}
