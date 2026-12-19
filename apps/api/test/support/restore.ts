// The restore tool against this worker's harness database and two buckets of the spec's own: a
// journal bucket with Object Lock, like the operations bucket, and an attachments bucket. The
// entries other specs leave in the shared operations bucket are never read (they are never
// removed), and the tool's attachment verification never lists or deletes another spec's
// objects. setupRestoreTool() creates both before the spec and empties and deletes them after it;
// the tool is the real RestoreModule with the application's configuration, the two buckets and
// the application's logger, whose lines logged() reads. Call it after setupGovernanceApp().
//
//   setupRestoreTool();
//   const snapshot = await databaseNow();
//   await putEntry({ type: 'MEMBERSHIP_ENDED', userId, organizationId, membershipId,
//                    occurredAt: minutesFrom(snapshot, -30) });
//   expect(await runRestore(snapshot)).toBe(EXIT.DONE);
//
// runBuiltTool() runs dist/restore.js as the operator does (build it first with buildApi()), and
// dumpDatabase() and restoreDatabase() go through `docker compose exec postgres`, as a restore on
// the host does.
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  ListObjectVersionsCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Test, type TestingModule } from '@nestjs/testing';
import { AppConfig } from '../../src/common/config/config.module';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { ApiLogger } from '../../src/common/logging/logger.module';
import { securityEventKey } from '../../src/common/storage/security-journal';
import { OperationsStorage, StorageService } from '../../src/common/storage/storage.service';
import { type ExitCode, RestoreSteps } from '../../src/modules/restore/restore-steps';
import { RestoreModule } from '../../src/modules/restore/restore.module';
import { quoteName, withAdmin } from '../integration/global-setup';
import { appGet, testDb } from './accounts-app';

const API_DIR = path.resolve(__dirname, '../..');
const REPOSITORY_DIR = path.resolve(API_DIR, '../..');

let tool: TestingModule | undefined;
let bucket = '';
let attachmentsBucket = '';

/** Removes every version of every object, with the bypass permission a test has, then the bucket. */
async function dropBucket(name: string): Promise<void> {
  const s3 = appGet(S3Client);
  let more = true;
  while (more) {
    const page = await s3.send(new ListObjectVersionsCommand({ Bucket: name }));
    const versions = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])];
    for (const { Key, VersionId } of versions) {
      await s3.send(
        new DeleteObjectCommand({
          Bucket: name,
          Key,
          VersionId,
          BypassGovernanceRetention: true,
        }),
      );
    }
    more = versions.length > 0;
  }
  await s3.send(new DeleteBucketCommand({ Bucket: name }));
}

/** Registers the hooks that create the spec's two buckets and the tool over them. */
export function setupRestoreTool(): void {
  beforeAll(async () => {
    bucket = `workaholyx-test-restore-${uuidv7()}`;
    attachmentsBucket = `workaholyx-test-files-${uuidv7()}`;
    // The deletion journal's completion entry is a locked put, which a bucket without Object
    // Lock refuses.
    await appGet(S3Client).send(
      new CreateBucketCommand({ Bucket: bucket, ObjectLockEnabledForBucket: true }),
    );
    await appGet(S3Client).send(new CreateBucketCommand({ Bucket: attachmentsBucket }));
    const { env, values } = appGet(AppConfig);
    tool = await Test.createTestingModule({ imports: [RestoreModule] })
      .overrideProvider(AppConfig)
      .useValue(
        new AppConfig(
          { ...env, s3: { ...env.s3, bucket: attachmentsBucket, operationsBucket: bucket } },
          values,
        ),
      )
      .overrideProvider(ApiLogger)
      .useValue(appGet(ApiLogger))
      .compile();
    await tool.init();
  });
  afterAll(async () => {
    if (tool !== undefined) {
      await tool.close();
      tool = undefined;
    }
    for (const name of [bucket, attachmentsBucket]) await dropBucket(name);
  });
}

/** A provider of the tool, such as its OperationsStorage for a fault injected with jest.spyOn. */
export function toolGet<T>(type: abstract new (...args: never[]) => T): T {
  if (tool === undefined) throw new Error('Call setupRestoreTool() first.');
  return tool.get(type);
}

/** The spec's journal bucket, for the built tool run as a process. */
export const toolBucket = (): string => bucket;

/** The spec's attachments bucket. */
export const toolAttachmentsBucket = (): string => attachmentsBucket;

/** Runs the tool's steps for a backup whose snapshot finished at `snapshotFinishedAt`. */
export const runRestore = (snapshotFinishedAt: Date): Promise<ExitCode> =>
  toolGet(RestoreSteps).run(snapshotFinishedAt);

/** The database's clock now: the tests' snapshot times are set from it, never from the process. */
export async function databaseNow(): Promise<Date> {
  const [row] = await testDb().prisma.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
  if (row === undefined) throw new Error('No clock.');
  return row.now;
}

export const minutesFrom = (time: Date, minutes: number): Date =>
  new Date(time.getTime() + minutes * 60_000);

/** A security event as the writer stores it: its type, its time and the IDs that apply. */
export interface TestEntry {
  readonly type: string;
  readonly occurredAt: Date;
  readonly userId: string;
  readonly organizationId?: string;
  readonly workspaceId?: string;
  readonly membershipId?: string;
  readonly sessionId?: string;
}

/** Stores `entry` in the spec's bucket under the writer's key for its time; returns the key. */
export async function putEntry({ occurredAt, ...ids }: TestEntry): Promise<string> {
  const key = securityEventKey(occurredAt, uuidv7());
  await putText(key, JSON.stringify({ ...ids, occurredAt: occurredAt.toISOString() }));
  return key;
}

/** Stores `text` at `key` in the spec's bucket, for an entry the writer could not have written. */
export async function putText(key: string, text: string): Promise<void> {
  await toolGet(OperationsStorage).put(key, Buffer.from(text, 'utf8'), 'application/json');
}

/**
 * Removes every version of `key` from the spec's bucket, so a later test does not read it. A
 * delete without a version would leave a delete marker, which the tool reads as a deleted entry.
 */
export async function removeEntry(key: string): Promise<void> {
  const s3 = appGet(S3Client);
  const page = await s3.send(new ListObjectVersionsCommand({ Bucket: bucket, Prefix: key }));
  for (const { Key, VersionId } of [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])]) {
    if (Key !== key) continue;
    await s3.send(
      new DeleteObjectCommand({ Bucket: bucket, Key, VersionId, BypassGovernanceRetention: true }),
    );
  }
}

/** Removes the delete markers of `key`, as an operator does once a hidden entry is explained. */
export async function unhideEntry(key: string): Promise<void> {
  const s3 = appGet(S3Client);
  const page = await s3.send(new ListObjectVersionsCommand({ Bucket: bucket, Prefix: key }));
  for (const { Key, VersionId } of page.DeleteMarkers ?? []) {
    if (Key === key) await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key, VersionId }));
  }
}

/** Hides `key` behind a delete marker, as a delete without a version ID does under Object Lock. */
export async function hideEntry(key: string): Promise<void> {
  await appGet(S3Client).send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
}

/**
 * Gives every ACTIVE and REMOVED file row an object in the spec's attachments bucket, except the
 * keys in `missing`, so that the tool's attachment verification stops only where a test means it
 * to. The bodies are a few fixed bytes.
 */
export async function storeFileObjects(missing: readonly string[] = []): Promise<void> {
  const files = await testDb().prisma.$queryRaw<{ key: string }[]>`
    SELECT object_key AS key FROM attachments WHERE state IN ('ACTIVE', 'REMOVED')`;
  for (const { key } of files) {
    if (!missing.includes(key)) {
      await toolGet(StorageService).put(key, Buffer.from('file\n'), 'text/plain');
    }
  }
}

/**
 * Every row the tool may write, as JSON in a fixed order; two snapshots are equal only if no such
 * row changed, its `updated_at` included.
 */
export async function restoreSnapshot(): Promise<unknown[]> {
  const tables = [
    'sessions',
    'invitations',
    'auth_tokens',
    'jobs',
    'organization_memberships',
    'workspace_memberships',
    'membership_events',
    'password_credentials',
    'dispute_cases',
    'dispute_handler_events',
    'cards',
    'card_changes',
    'attachments',
    'card_deletion_records',
    'boards',
  ];
  const snapshot: unknown[] = [];
  for (const table of tables) {
    // The names come from the list above, never from a test.
    const [row] = await testDb().prisma.$queryRawUnsafe<{ rows: unknown }[]>(
      `SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text) AS rows FROM ${table} t`,
    );
    snapshot.push(row?.rows ?? null);
  }
  return snapshot;
}

/** What the built tool printed: its exit code, its log events in order, and all of its output. */
export interface ToolRun {
  readonly code: number | null;
  readonly events: readonly string[];
  /** Standard output and standard error together, for a check that a value never appears. */
  readonly text: string;
}

/**
 * Runs `node dist/restore.js` with `args` against the harness database and the spec's buckets;
 * `env` adds or removes variables. Every line on standard output must be one JSON log line (the
 * tool's logger), or this throws; standard error is only kept for `text`.
 */
export async function runBuiltTool(
  args: readonly string[],
  env: Record<string, string | undefined> = {},
): Promise<ToolRun> {
  const child = spawn(process.execPath, ['dist/restore.js', ...args], {
    cwd: API_DIR,
    env: {
      ...process.env,
      NODE_OPTIONS: undefined,
      NODE_ENV: undefined,
      DATABASE_URL: testDb().url,
      S3_BUCKET_OPERATIONS: bucket,
      S3_BUCKET_ATTACHMENTS: attachmentsBucket,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk.toString()));
  // 'close' waits for the streams as well as the exit, so no line is lost.
  const [code] = (await once(child, 'close')) as [number | null];
  const out = stdout.join('');
  const events = out
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => (JSON.parse(line) as { event?: string }).event)
    .filter((event) => event !== undefined);
  return { code, events, text: out + stderr.join('') };
}

/** Runs `command` in the Compose PostgreSQL container; resolves with its standard output. */
function inPostgres(command: readonly string[], input?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'docker',
      ['compose', 'exec', '-T', 'postgres', ...command],
      { cwd: REPOSITORY_DIR, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error === null) resolve(stdout);
        else reject(new Error(`${command[0] ?? ''} failed: ${stderr.toString().trim()}`));
      },
    );
    child.stdin?.end(input);
  });
}

/** The role the harness connects as, which is the container's own superuser. */
const role = (): string => new URL(testDb().url).username;

/**
 * Runs `script` through psql in the Compose PostgreSQL on `database`, with the psql variables
 * `variables`, and stops at the first error as the runbook's command does; `flags` are the
 * command's other psql options (`-q -A -t` for a check that must print nothing). Resolves with
 * psql's output; rejects with its error text.
 */
export async function runPsql(
  database: string,
  variables: Readonly<Record<string, string>>,
  script: string,
  flags: readonly string[] = [],
): Promise<string> {
  const settings = Object.entries(variables).flatMap(([name, value]) => ['-v', `${name}=${value}`]);
  const output = await inPostgres(
    ['psql', ...flags, '-v', 'ON_ERROR_STOP=1', '-U', role(), '-d', database, ...settings],
    Buffer.from(script),
  );
  return output.toString('utf8');
}

/** A custom-format dump of `database`, as the backup script takes it. */
export const dumpDatabase = (database: string): Promise<Buffer> =>
  inPostgres(['pg_dump', '-Fc', '-U', role(), '-d', database]);

/**
 * Creates `database` empty (dropping one a previous spec of this worker left) and restores `dump`
 * into it. The name must follow the harness naming, so the run's teardown drops it.
 */
export async function restoreDatabase(database: string, dump: Buffer): Promise<void> {
  await withAdmin(async (admin) => {
    await admin.query(`DROP DATABASE IF EXISTS ${quoteName(database)} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${quoteName(database)}`);
  });
  await inPostgres(
    ['pg_restore', '--no-owner', '--exit-on-error', '-U', role(), '-d', database],
    dump,
  );
}
