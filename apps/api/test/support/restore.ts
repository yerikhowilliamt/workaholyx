// The restore tool against this worker's harness database and a journal bucket of the spec's own,
// so the entries other specs leave in the shared operations bucket are never read (they are never
// removed). setupRestoreTool() creates the bucket before the spec and empties and deletes it after
// it; the tool is the real RestoreModule with the application's configuration, the bucket and the
// application's logger, whose lines logged() reads. Call it after setupGovernanceApp().
//
//   setupRestoreTool();
//   const snapshot = await databaseNow();
//   await putEntry({ type: 'MEMBERSHIP_ENDED', userId, organizationId, membershipId,
//                    occurredAt: minutesFrom(snapshot, -30) });
//   expect(await runRestore(snapshot)).toBe(EXIT.DONE);
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Test, type TestingModule } from '@nestjs/testing';
import { AppConfig } from '../../src/common/config/config.module';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { ApiLogger } from '../../src/common/logging/logger.module';
import { securityEventKey } from '../../src/common/storage/security-journal';
import { OperationsStorage } from '../../src/common/storage/storage.service';
import { type ExitCode, RestoreSteps } from '../../src/modules/restore/restore-steps';
import { RestoreModule } from '../../src/modules/restore/restore.module';
import { appGet, testDb } from './accounts-app';

let tool: TestingModule | undefined;
let bucket = '';

/** Registers the hooks that create the spec's journal bucket and the tool over it. */
export function setupRestoreTool(): void {
  beforeAll(async () => {
    bucket = `workaholyx-test-restore-${uuidv7()}`;
    await appGet(S3Client).send(new CreateBucketCommand({ Bucket: bucket }));
    const { env, values } = appGet(AppConfig);
    tool = await Test.createTestingModule({ imports: [RestoreModule] })
      .overrideProvider(AppConfig)
      .useValue(new AppConfig({ ...env, s3: { ...env.s3, operationsBucket: bucket } }, values))
      .overrideProvider(ApiLogger)
      .useValue(appGet(ApiLogger))
      .compile();
    await tool.init();
  });
  afterAll(async () => {
    if (tool !== undefined) {
      for (const key of await toolGet(OperationsStorage).list('')) {
        await appGet(S3Client).send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
      }
      await tool.close();
      tool = undefined;
    }
    await appGet(S3Client).send(new DeleteBucketCommand({ Bucket: bucket }));
  });
}

/** A provider of the tool, such as its OperationsStorage for a fault injected with jest.spyOn. */
export function toolGet<T>(type: abstract new (...args: never[]) => T): T {
  if (tool === undefined) throw new Error('Call setupRestoreTool() first.');
  return tool.get(type);
}

/** The spec's journal bucket, for the built tool run as a process. */
export const toolBucket = (): string => bucket;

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

/** Removes `key` from the spec's bucket, so a later test does not read it. */
export async function removeEntry(key: string): Promise<void> {
  await appGet(S3Client).send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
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
