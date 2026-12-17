// The deletion journal against the Compose MinIO (System Design §5.4.1, §5.4.2 steps 2 and 6):
// the intent and the completion entry are put in the operations bucket with the IDs and times of
// the design and nothing else, locked in governance mode for the retention the caller gives, so
// that a delete of the stored version without the bypass permission is refused. The bucket itself
// is versioned and has Object Lock enabled. A put that fails is a StorageUnavailable for the
// caller to retry; a retry writes the same body again.
import {
  DeleteObjectCommand,
  GetBucketVersioningCommand,
  GetObjectCommand,
  GetObjectLockConfigurationCommand,
  GetObjectRetentionCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { CONFIGURED_VALUES } from '../../src/common/config/configured-values';
import { ApiLogger } from '../../src/common/logging/logger.module';
import {
  DEFAULT_STORAGE_TIME_LIMITS,
  OperationsStorage,
  StorageService,
  StorageUnavailable,
} from '../../src/common/storage/storage.service';
import {
  deletionCompletionKey,
  deletionIntentKey,
  putDeletionCompletion,
  putDeletionIntent,
} from '../../src/modules/jobs/deletion-journal';
import { appGet, linesSince, logged, logMark, setupGovernanceApp } from '../support/governance-app';

setupGovernanceApp();

const BUCKET = process.env.S3_BUCKET_OPERATIONS ?? '';
// The configured value (System Design 6.2), so a change of it reaches the journal.
const RETENTION = CONFIGURED_VALUES.deletionJournal;
const RETENTION_SECONDS = RETENTION.retentionSeconds;
const operations = (): OperationsStorage => appGet(OperationsStorage);
const s3 = (): S3Client => appGet(S3Client);
const written: { key: string; versionId: string }[] = [];

const ids = () => ({
  cardId: uuidv7(),
  workspaceId: uuidv7(),
  requestedByUserId: uuidv7(),
  jobId: uuidv7(),
});

/** The versions of a key, remembered so the run removes them with the bypass permission. */
async function versionsOf(key: string): Promise<{ versionId: string }[]> {
  const versions = await operations().listVersions(key);
  for (const { versionId } of versions) written.push({ key, versionId });
  return versions;
}

async function bodyOf(key: string, versionId: string): Promise<{ text: string; type?: string }> {
  const answer = await s3().send(
    new GetObjectCommand({ Bucket: BUCKET, Key: key, VersionId: versionId }),
  );
  return { text: (await answer.Body?.transformToString()) ?? '', type: answer.ContentType };
}

afterAll(async () => {
  for (const { key, versionId } of written) {
    await s3().send(
      new DeleteObjectCommand({
        Bucket: BUCKET,
        Key: key,
        VersionId: versionId,
        BypassGovernanceRetention: true,
      }),
    );
  }
});

it('the operations bucket has Object Lock and versioning enabled', async () => {
  const lock = await s3().send(new GetObjectLockConfigurationCommand({ Bucket: BUCKET }));
  const versioning = await s3().send(new GetBucketVersioningCommand({ Bucket: BUCKET }));

  expect(lock.ObjectLockConfiguration?.ObjectLockEnabled).toBe('Enabled');
  expect(versioning.Status).toBe('Enabled');
});

describe('the intent entry', () => {
  it('holds the IDs and times of the design and nothing else, at the key of the card', async () => {
    const entry = { ...ids(), authorizedAt: new Date('2026-12-17T08:30:15.250Z') };

    await putDeletionIntent(operations(), RETENTION, entry);

    const key = `deletion-journal/${entry.cardId}/intent`;
    expect(deletionIntentKey(entry.cardId)).toBe(key);
    const [version, ...more] = await versionsOf(key);
    expect(more).toEqual([]);
    const stored = await bodyOf(key, version?.versionId ?? '');
    expect(stored.type).toBe('application/json');
    expect(JSON.parse(stored.text)).toStrictEqual({
      cardId: entry.cardId,
      workspaceId: entry.workspaceId,
      requestedByUserId: entry.requestedByUserId,
      authorizedAt: '2026-12-17T08:30:15.250Z',
      jobId: entry.jobId,
    });
  });

  it('is locked in governance mode until about now plus the retention', async () => {
    const entry = { ...ids(), authorizedAt: new Date() };
    const before = Date.now();
    await putDeletionIntent(operations(), RETENTION, entry);
    const after = Date.now();

    const key = deletionIntentKey(entry.cardId);
    const [version] = await versionsOf(key);
    const { Retention } = await s3().send(
      new GetObjectRetentionCommand({ Bucket: BUCKET, Key: key, VersionId: version?.versionId }),
    );

    expect(Retention?.Mode).toBe('GOVERNANCE');
    const until = Retention?.RetainUntilDate?.getTime() ?? 0;
    // S3 keeps the time to the second.
    expect(until).toBeGreaterThanOrEqual(before + RETENTION_SECONDS * 1000 - 1000);
    expect(until).toBeLessThanOrEqual(after + RETENTION_SECONDS * 1000 + 1000);
  });

  it('takes the retention from the value it is given, not from a constant', async () => {
    const entry = { ...ids(), authorizedAt: new Date() };
    const before = Date.now();
    await putDeletionIntent(
      operations(),
      { retentionSeconds: 90, objectLockMode: RETENTION.objectLockMode },
      entry,
    );

    const key = deletionIntentKey(entry.cardId);
    const [version] = await versionsOf(key);
    const { Retention } = await s3().send(
      new GetObjectRetentionCommand({ Bucket: BUCKET, Key: key, VersionId: version?.versionId }),
    );

    const until = Retention?.RetainUntilDate?.getTime() ?? 0;
    expect(until).toBeGreaterThanOrEqual(before + 90_000 - 1000);
    expect(until).toBeLessThanOrEqual(Date.now() + 90_000 + 1000);
  });

  it('cannot be deleted without the bypass header: the provider refuses the version', async () => {
    const entry = { ...ids(), authorizedAt: new Date() };
    await putDeletionIntent(operations(), RETENTION, entry);
    const key = deletionIntentKey(entry.cardId);
    const [version] = await versionsOf(key);

    await expect(
      s3().send(
        new DeleteObjectCommand({ Bucket: BUCKET, Key: key, VersionId: version?.versionId }),
      ),
    ).rejects.toMatchObject({ name: 'InvalidRequest', $metadata: { httpStatusCode: 400 } });

    // The entry is still there.
    expect(await bodyOf(key, version?.versionId ?? '')).toMatchObject({ type: 'application/json' });
  });

  it('a retry puts the same body again, as a second version', async () => {
    const entry = { ...ids(), authorizedAt: new Date('2026-12-17T01:02:03.004Z') };

    await putDeletionIntent(operations(), RETENTION, entry);
    await putDeletionIntent(operations(), RETENTION, entry);

    const key = deletionIntentKey(entry.cardId);
    const versions = await versionsOf(key);
    expect(versions).toHaveLength(2);
    const bodies = await Promise.all(versions.map(({ versionId }) => bodyOf(key, versionId)));
    expect(bodies[0]?.text).toBe(bodies[1]?.text);
  });

  it('is written to the operations bucket, never the attachments bucket', async () => {
    const entry = { ...ids(), authorizedAt: new Date() };
    await putDeletionIntent(operations(), RETENTION, entry);
    await versionsOf(deletionIntentKey(entry.cardId));

    // The attachments adapter finds no such object, so the entry is not in its bucket.
    await expect(
      appGet(StorageService).head(deletionIntentKey(entry.cardId)),
    ).rejects.toBeInstanceOf(StorageUnavailable);
  });
});

describe('the completion entry', () => {
  it('holds the card ID and the completion time, locked like the intent', async () => {
    const cardId = uuidv7();
    await putDeletionCompletion(operations(), RETENTION, {
      cardId,
      completedAt: new Date('2026-12-17T09:00:00.500Z'),
    });

    const key = `deletion-journal/${cardId}/complete`;
    expect(deletionCompletionKey(cardId)).toBe(key);
    const [version, ...more] = await versionsOf(key);
    expect(more).toEqual([]);
    const stored = await bodyOf(key, version?.versionId ?? '');
    expect(stored.type).toBe('application/json');
    expect(JSON.parse(stored.text)).toStrictEqual({
      cardId,
      completedAt: '2026-12-17T09:00:00.500Z',
    });
    const { Retention } = await s3().send(
      new GetObjectRetentionCommand({ Bucket: BUCKET, Key: key, VersionId: version?.versionId }),
    );
    expect(Retention?.Mode).toBe('GOVERNANCE');
  });
});

describe('a put that fails', () => {
  // Fault injection at the adapter's seam: the same adapter over a client whose endpoint refuses
  // connections, so nothing is stored and the provider's reason never reaches the caller.
  it('is a StorageUnavailable for the caller to retry, logged without the key', async () => {
    const dead = new S3Client({
      region: 'us-east-1',
      endpoint: 'http://127.0.0.1:1',
      forcePathStyle: true,
      credentials: { accessKeyId: 'fake-key-id-journal', secretAccessKey: 'fake-secret-journal' },
      maxAttempts: 1,
    });
    const failing = new OperationsStorage(
      dead,
      BUCKET,
      DEFAULT_STORAGE_TIME_LIMITS,
      appGet(ApiLogger),
    );
    const entry = { ...ids(), authorizedAt: new Date() };
    const mark = logMark();

    await expect(putDeletionIntent(failing, RETENTION, entry)).rejects.toBeInstanceOf(
      StorageUnavailable,
    );

    expect(logged('storage.failed', mark)).toMatchObject([{ operation: 'put', reason: 'FAILED' }]);
    for (const line of linesSince(mark)) expect(line).not.toContain(entry.cardId);
    expect(await operations().listVersions(deletionIntentKey(entry.cardId))).toEqual([]);
    dead.destroy();
  });
});
