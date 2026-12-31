// The stack of the browser tests, started once per run by Playwright's global setup: its own
// database, the built API and worker, and the built web app. Needs the Compose services and .env.
//
//   browser -> web app (next start) -> recorder (port 3100) -> API -> workaholyx_test_<8 hex>_web
//
// The web app runs three times from the same build: with the design system page switched on, which
// every test uses; as a release starts it, without that variable; and with a Google client ID.
//
// The recorder forwards every request unchanged, except for one header of the web app with a Google
// client ID (see googleWebOrigin()), and keeps what the API received and answered, so
// a test can compare it with what the browser sent and got: see recorded().
//
// The recorder's port is fixed, because Next.js writes the API's address into the build. It is
// also the lock: a second run on this machine fails on it before it can touch the first one's
// build in .next.
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import createTemplate, {
  databaseUrl,
  quoteName,
  runPrefix,
  templateName,
  withAdmin,
} from '../../../api/test/integration/global-setup';
import dropDatabases from '../../../api/test/integration/global-teardown';
import { mailpitSmtpUrl } from '../../../api/test/support/mailpit';

const WEB_DIR = path.resolve(__dirname, '../..');
const API_DIR = path.resolve(WEB_DIR, '../api');
const NEXT_BIN = path.join(WEB_DIR, 'node_modules/next/dist/bin/next');
/** What the API, the worker and the web app printed; kept after the run to explain a failure. */
const LOG_DIR = path.join(WEB_DIR, 'test-results/stack');
const LOOPBACK = '127.0.0.1';
const RECORDER_PORT = 3100;
const RECORDER_URL = `http://${LOOPBACK}:${String(RECORDER_PORT)}`;
const RECORDS_PATH = '/__recorded';
/** Fake, in the form of a real one. */
export const GOOGLE_CLIENT_ID = '000000000000-fake.apps.googleusercontent.com';
const READY_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 15_000;

/** One request as the API received it, and its answer as the API sent it. */
export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly received: IncomingHttpHeaders;
  readonly status: number;
  /** The answer's headers; Set-Cookie as its digest, because it holds the session token. */
  readonly sent: Readonly<Record<string, string>>;
  readonly body: string;
}

/** The origin of the web app under test. Set by the global setup, before the tests start. */
export function webOrigin(): string {
  return fromSetup('WORKAHOLYX_TEST_WEB_ORIGIN');
}

/** The same build started without WEB_DESIGN_PAGE, as a release starts it. */
export function plainWebOrigin(): string {
  return fromSetup('WORKAHOLYX_TEST_PLAIN_WEB_ORIGIN');
}

/**
 * The same build started with a Google client ID. The API accepts changes from `webOrigin()` only,
 * so the recorder names that one in the `Origin` of this app's requests. Cookies ignore the port.
 */
export function googleWebOrigin(): string {
  return fromSetup('WORKAHOLYX_TEST_GOOGLE_WEB_ORIGIN');
}

/** The API itself, without the web app or the recorder in front of it. */
export function apiUrl(): string {
  return fromSetup('WORKAHOLYX_TEST_API_URL');
}

function fromSetup(name: string): string {
  const value = process.env[name];
  if (value === undefined) throw new Error(`${name} is not set: run pnpm test:browser.`);
  return value;
}

/** Everything that reached the API through the web app so far, oldest first. */
export async function recorded(): Promise<RecordedRequest[]> {
  return (await (await fetch(`${RECORDER_URL}${RECORDS_PATH}`)).json()) as RecordedRequest[];
}

/** Everything the API, the worker and the web app have printed so far. */
export function printed(): string {
  return readdirSync(LOG_DIR)
    .map((name) => readFileSync(path.join(LOG_DIR, name), 'utf8'))
    .join('\n');
}

export function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function withoutSecrets(headers: IncomingHttpHeaders): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => {
      const text = Array.isArray(value) ? value.join('\n') : (value ?? '');
      return [name, name === 'set-cookie' || name === 'cookie' ? digest(text) : text];
    }),
  );
}

async function startRecorder(
  apiPort: () => number,
  sameOrigin: Record<string, string>,
): Promise<() => Promise<void>> {
  const records: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    if (req.url === RECORDS_PATH) {
      res.end(JSON.stringify(records));
      return;
    }
    const { method = '', url = '' } = req;
    const { origin = '' } = req.headers;
    const headers = { ...req.headers, ...(origin in sameOrigin && { origin: sameOrigin[origin] }) };
    const upstream = httpRequest(
      { host: LOOPBACK, port: apiPort(), method, path: url, headers },
      (answer) => {
        const chunks: Buffer[] = [];
        answer.on('data', (chunk: Buffer) => chunks.push(chunk));
        answer.on('end', () => {
          const body = Buffer.concat(chunks);
          const status = answer.statusCode ?? 0;
          // Kept before the answer is passed on, so a test that has the answer finds the record.
          records.push({
            method,
            path: url,
            received: withoutSecrets(headers),
            status,
            sent: withoutSecrets(answer.headers),
            body: body.toString(),
          });
          res.writeHead(status, answer.rawHeaders);
          res.end(body);
        });
      },
    );
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  // Next's rewrite proxy reuses a connection until the server closes it, whatever the Keep-Alive
  // header announced, and answers 500 to a request sent as it closes. So an idle connection is
  // never closed here; the teardown closes them all.
  server.keepAliveTimeout = 0;
  server.listen(RECORDER_PORT, LOOPBACK);
  try {
    await once(server, 'listening');
  } catch (error: unknown) {
    throw new Error(
      `Port ${String(RECORDER_PORT)} is in use: another browser test run is active on this machine.`,
      { cause: error },
    );
  }
  return async () => {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  };
}

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, LOOPBACK);
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

/** Runs a build step; its output is part of the error, because compilers report on stdout. */
async function build(command: string, args: string[], cwd: string, env = process.env) {
  try {
    await promisify(execFile)(command, args, { cwd, env });
  } catch (error: unknown) {
    const { stdout = '', stderr = '' } = error as { stdout?: string; stderr?: string };
    throw new Error(`${command} ${args.join(' ')} failed:\n${stdout}${stderr}`, { cause: error });
  }
}

interface Service {
  readonly name: string;
  readonly process: ChildProcess;
  /** Named in an error, never printed: CI's output is public, and Next.js writes full URLs. */
  readonly logFile: string;
  readonly output: () => string;
}

function start(name: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Service {
  mkdirSync(LOG_DIR, { recursive: true });
  const logFile = path.join(LOG_DIR, `${name}.log`);
  const log = openSync(logFile, 'w');
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', log, log] });
  closeSync(log);
  return { name, process: child, logFile, output: () => readFileSync(logFile, 'utf8') };
}

function hasEnded({ process: child }: Service): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

async function until(service: Service, isReady: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (!(await isReady())) {
    if (hasEnded(service) || Date.now() > deadline) {
      throw new Error(`The ${service.name} did not become ready: see ${service.logFile}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function answers(url: string): () => Promise<boolean> {
  return () =>
    fetch(url).then(
      (response) => response.ok,
      () => false,
    );
}

/** Asks the process to end and waits for it; one that does not is killed, and that is an error. */
async function stop(service: Service): Promise<void> {
  if (hasEnded(service)) return;
  const exited = once(service.process, 'exit');
  const timer = setTimeout(() => service.process.kill('SIGKILL'), STOP_TIMEOUT_MS);
  service.process.kill('SIGTERM');
  await exited;
  clearTimeout(timer);
  if (service.process.signalCode === 'SIGKILL') {
    throw new Error(`The ${service.name} ignored SIGTERM: see ${service.logFile}`);
  }
}

/**
 * Starts the stack and returns the function that stops it, which Playwright also calls after a
 * failing test. That function fails the run when a process or a database is left behind.
 */
export default async function startStack(): Promise<() => Promise<void>> {
  const cleanups: (() => Promise<void>)[] = [];
  // Newest first; every step runs, whatever the ones before it did.
  const cleanUp = async (): Promise<void> => {
    const errors: unknown[] = [];
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup().catch((error: unknown) => errors.push(error));
    }
    if (errors.length > 0) throw new AggregateError(errors, 'The browser test stack did not stop');
  };
  let stopping: Promise<void> | undefined;
  const stopStack = (): Promise<void> => (stopping ??= cleanUp());
  // Ctrl+C on the root script: pnpm sends SIGTERM after it, on which Playwright would end at once,
  // in the middle of its own cleanup.
  process.once('SIGTERM', () => {
    void stopStack()
      .catch((error: unknown) => {
        console.error(error);
      })
      .finally(() => process.exit(143));
  });

  try {
    const [apiPort, webPort, plainPort, googlePort] = [
      await freePort(),
      await freePort(),
      await freePort(),
      await freePort(),
    ];
    const origin = `http://localhost:${String(webPort)}`;
    const googleOrigin = `http://localhost:${String(googlePort)}`;
    cleanups.push(await startRecorder(() => apiPort, { [googleOrigin]: origin }));

    const webEnv: NodeJS.ProcessEnv = {
      ...process.env,
      // Not at build time: the web app reads it when it runs.
      GOOGLE_CLIENT_ID: '',
      NODE_ENV: 'production',
      NEXT_TELEMETRY_DISABLED: '1',
      API_PROXY_TARGET: RECORDER_URL,
    };
    await build('pnpm', ['--filter', '@workaholyx/api', 'build'], WEB_DIR);
    await build(process.execPath, [NEXT_BIN, 'build'], WEB_DIR, webEnv);

    // After the builds: Playwright does not run the cleanups when it is interrupted before this
    // function has returned, and this way only a few seconds of that are left.
    // Reads the root .env into process.env, where variables that are already set win.
    await createTemplate();
    cleanups.push(dropDatabases);
    const database = `${runPrefix()}_web`;
    await withAdmin((admin) =>
      admin.query(
        `CREATE DATABASE ${quoteName(database)} TEMPLATE ${quoteName(templateName(runPrefix()))}`,
      ),
    );

    const apiEnv: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(apiPort),
      DATABASE_URL: databaseUrl(database),
      PUBLIC_ORIGIN: origin,
      // The recorder is the API's peer, so a test can name its own client address in
      // X-Forwarded-For and does not share the rate limits of the others.
      TRUSTED_PROXY_ADDRESSES: LOOPBACK,
      SMTP_URL: mailpitSmtpUrl(process.env.SMTP_URL),
      GOOGLE_CLIENT_ID: '',
      REDIS_URL: '',
    };
    const api = start('API', ['dist/main.js'], API_DIR, apiEnv);
    cleanups.push(() => stop(api));
    const worker = start('worker', ['dist/worker.js'], API_DIR, apiEnv);
    cleanups.push(() => stop(worker));
    const startWeb = (name: string, port: number, env: Record<string, string>): Service => {
      const service = start(
        name,
        [NEXT_BIN, 'start', '--hostname', 'localhost', '--port', String(port)],
        WEB_DIR,
        { ...webEnv, WEB_DESIGN_PAGE: '', ...env },
      );
      cleanups.push(() => stop(service));
      return service;
    };
    const web = startWeb('web-app', webPort, { WEB_DESIGN_PAGE: '1' });
    const plainOrigin = `http://localhost:${String(plainPort)}`;
    // Of spaces only, which counts as absent.
    const plainWeb = startWeb('web-app-plain', plainPort, { GOOGLE_CLIENT_ID: '  ' });
    const googleWeb = startWeb('web-app-google', googlePort, {
      GOOGLE_CLIENT_ID: ` ${GOOGLE_CLIENT_ID} `,
    });

    const url = `http://${LOOPBACK}:${String(apiPort)}`;
    await Promise.all([
      until(api, answers(`${url}/health/ready`)),
      until(worker, () =>
        Promise.resolve(worker.output().includes('"event":"job.runner_started"')),
      ),
      until(web, answers(origin)),
      until(plainWeb, answers(plainOrigin)),
      until(googleWeb, answers(googleOrigin)),
    ]);

    // Playwright's workers start later and inherit these.
    process.env.WORKAHOLYX_TEST_WEB_ORIGIN = origin;
    process.env.WORKAHOLYX_TEST_API_URL = url;
    process.env.WORKAHOLYX_TEST_PLAIN_WEB_ORIGIN = plainOrigin;
    process.env.WORKAHOLYX_TEST_GOOGLE_WEB_ORIGIN = googleOrigin;
    return stopStack;
  } catch (error: unknown) {
    await stopStack().catch((cleanupError: unknown) => {
      console.error(cleanupError);
    });
    throw error;
  }
}
