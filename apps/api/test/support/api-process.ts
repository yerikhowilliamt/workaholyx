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
// realtime); `kill()` ends it without a chance to clean up, as a crash does. startWorkerProcess
// starts the built worker (dist/worker.js) the same way, for the shutdown clauses of V-15.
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
/** The `application_name` of every database connection of the worker process. */
export const WORKER_PROCESS_APPLICATION_NAME = 'workaholyx-worker-process';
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
  /** Sends `signal` (SIGTERM by default) and resolves with the exit code once it has ended. */
  stop(signal?: NodeJS.Signals): Promise<number | null>;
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

interface Child {
  readonly process: ChildProcess;
  readonly output: () => string;
  /** Resolves once the process has ended and all it wrote has been read. */
  readonly exited: Promise<unknown>;
}

/** Spawns `node <entry>` in the API folder with the database tagged as `applicationName`. */
function spawnChild(
  entry: string,
  databaseUrl: string,
  applicationName: string,
  env: Record<string, string | undefined>,
): Child {
  const database = new URL(databaseUrl);
  database.searchParams.set('application_name', applicationName);
  const output: string[] = [];
  const child: ChildProcess = spawn(process.execPath, [entry], {
    cwd: API_DIR,
    env: {
      ...process.env,
      // Jest's flag is not the application's, and NODE_ENV=test silences its logger.
      NODE_OPTIONS: undefined,
      NODE_ENV: undefined,
      DATABASE_URL: database.toString(),
      PUBLIC_ORIGIN,
      GOOGLE_CLIENT_ID: undefined,
      REDIS_URL: undefined,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (chunk: Buffer) => output.push(chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => output.push(chunk.toString()));
  return { process: child, output: () => output.join(''), exited: once(child, 'close') };
}

/** Polls `isReady` until it is true; throws with the output if the child exits or 30 s pass. */
async function untilReady(child: Child, name: string, isReady: () => Promise<boolean>) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    if (child.process.exitCode !== null) {
      // The exit can be seen before the last lines, which say why.
      await child.exited;
      throw new Error(
        `The ${name} process exited with ${String(child.process.exitCode)}:\n${child.output()}`,
      );
    }
    if (await isReady()) return;
    if (Date.now() > deadline) {
      child.process.kill('SIGKILL');
      throw new Error(`The ${name} process was not ready within 30 s:\n${child.output()}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function handle(child: Child): Omit<ApiProcess, 'url'> {
  return {
    output: child.output,
    async kill() {
      if (child.process.exitCode === null) child.process.kill('SIGKILL');
      await child.exited;
    },
    async stop(signal: NodeJS.Signals = 'SIGTERM') {
      if (child.process.exitCode === null) child.process.kill(signal);
      await child.exited;
      return child.process.exitCode;
    },
  };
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
  const port = await freePort();
  const child = spawnChild('dist/main.js', databaseUrl, API_PROCESS_APPLICATION_NAME, {
    PORT: String(port),
    ...env,
  });
  const url = `http://${LOOPBACK}:${String(port)}`;
  await untilReady(child, 'API', () =>
    fetch(`${url}/health/ready`).then(
      (response) => response.status === 200,
      () => false,
    ),
  );
  return { url, ...handle(child) };
}

/** The built worker as a separate process: the same handle as the API's, without a URL. */
export type WorkerProcess = Omit<ApiProcess, 'url'>;

/**
 * Starts `node dist/worker.js` on `databaseUrl` and resolves once its job runner has logged
 * `job.runner_started`. Throws, with the process's output, if it exits first or is not ready
 * within 30 s. The worker writes its readiness file at the fixed path of the image
 * (WORKER_READINESS_FILE); a test that kills it removes the file afterwards.
 */
export async function startWorkerProcess(
  databaseUrl: string,
  env: Record<string, string | undefined> = {},
): Promise<WorkerProcess> {
  const child = spawnChild('dist/worker.js', databaseUrl, WORKER_PROCESS_APPLICATION_NAME, env);
  await untilReady(child, 'worker', () =>
    Promise.resolve(child.output().includes('"event":"job.runner_started"')),
  );
  return handle(child);
}
