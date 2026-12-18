// The storage adapter against the Compose MinIO (System Design §5.2, §5.4.1): the success path of
// every operation the attachment routes and the cleanup jobs build on. A put stores the exact
// bytes and type, a copy repeats them at another key, a ranged get answers the bytes asked for
// with S3's Content-Range, a head answers the length and type, an existence check answers whether
// a key holds an object, and a delete removes the object and succeeds for a key with none.
// A list answers every key under a prefix across pages, a version list every version and delete
// marker (one entry per key in the unversioned attachments bucket), and a put with `retainUntil`
// locks its version in governance mode in the operations bucket.
// Failures and time limits are proven against a stub provider in storage-faults.int-spec.ts.
import { DeleteObjectCommand, GetObjectRetentionCommand, S3Client } from '@aws-sdk/client-s3';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import {
  OperationsStorage,
  StorageService,
  StorageUnavailable,
  type StoredObject,
} from '../../src/common/storage/storage.service';
import { appGet, setupGovernanceApp } from '../support/governance-app';

setupGovernanceApp();

const storage = (): StorageService => appGet(StorageService);
const operations = (): OperationsStorage => appGet(OperationsStorage);
const OPERATIONS_BUCKET = process.env.S3_BUCKET_OPERATIONS ?? '';
const temporaryKey = (): string => `uploads/cards/${uuidv7()}/${uuidv7()}`;
const BYTES = Buffer.from('%PDF-1.7\nstorage adapter bytes\n', 'latin1');
const written: string[] = [];

async function put(key: string): Promise<void> {
  written.push(key);
  await storage().put(key, BYTES, 'application/pdf');
}

async function bytesOf(object: StoredObject): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of object.body as AsyncIterable<Buffer>) chunks.push(chunk);
  return Buffer.concat(chunks);
}

afterAll(async () => {
  for (const key of written) await storage().delete(key);
});

it('a put stores the exact bytes and type; a get answers them whole', async () => {
  const key = temporaryKey();
  await put(key);
  const object = await storage().get(key);
  expect(await bytesOf(object)).toEqual(BYTES);
  expect(object).toMatchObject({
    contentLength: BYTES.length,
    contentType: 'application/pdf',
    contentRange: undefined,
  });
});

it('a copy puts the same bytes and type at the new key and keeps the source', async () => {
  const from = temporaryKey();
  const to = `attachments/cards/${uuidv7()}/${uuidv7()}`;
  await put(from);
  written.push(to);
  await storage().copy(from, to);
  const copied = await storage().get(to);
  expect(await bytesOf(copied)).toEqual(BYTES);
  expect(copied.contentType).toBe('application/pdf');
  expect(await bytesOf(await storage().get(from))).toEqual(BYTES);
});

it('a head answers the length and the type, and fails for a key with no object', async () => {
  const key = temporaryKey();
  await put(key);
  expect(await storage().head(key)).toEqual({
    contentLength: BYTES.length,
    contentType: 'application/pdf',
  });
  await expect(storage().head(temporaryKey())).rejects.toBeInstanceOf(StorageUnavailable);
});

it('exists answers true for a stored object and false for a key with none, in either bucket', async () => {
  const key = temporaryKey();
  await put(key);
  expect(await storage().exists(key)).toBe(true);
  expect(await storage().exists(temporaryKey())).toBe(false);
  expect(await operations().exists(`deletion-journal/${uuidv7()}/intent`)).toBe(false);
  // The operations bucket is another bucket: the attachments key is not found there.
  expect(await operations().exists(key)).toBe(false);
});

it('a ranged get answers the inclusive range with its length and Content-Range', async () => {
  const key = temporaryKey();
  await put(key);
  const object = await storage().get(key, { start: 2, end: 5 });
  expect(await bytesOf(object)).toEqual(BYTES.subarray(2, 6));
  expect(object).toMatchObject({
    contentLength: 4,
    contentType: 'application/pdf',
    contentRange: `bytes 2-5/${String(BYTES.length)}`,
  });
});

it('a delete removes the object, and a delete of a key with no object succeeds', async () => {
  const key = temporaryKey();
  await put(key);
  await storage().delete(key);
  await expect(storage().get(key)).rejects.toBeInstanceOf(StorageUnavailable);
  await expect(storage().delete(key)).resolves.toBeUndefined();
  await expect(storage().delete(temporaryKey())).resolves.toBeUndefined();
});

describe('list', () => {
  it('answers every key under the prefix across pages, and no key outside it', async () => {
    const card = uuidv7();
    const keys = Array.from({ length: 5 }, () => `attachments/cards/${card}/${uuidv7()}`);
    const outside = `attachments/cards/${uuidv7()}/${uuidv7()}`;
    for (const key of [...keys, outside]) await put(key);

    // Two keys a page: three pages, so a listing that stops at the first page answers two.
    const listed = await storage().list(`attachments/cards/${card}/`, 2);

    expect([...listed].sort()).toEqual([...keys].sort());
  });

  it('answers an empty list for a prefix with no key', async () => {
    await expect(storage().list(`attachments/cards/${uuidv7()}/`)).resolves.toEqual([]);
  });
});

describe('listVersions', () => {
  const versionIds: { key: string; versionId: string }[] = [];

  afterAll(async () => {
    const s3 = appGet(S3Client);
    for (const { key, versionId } of versionIds) {
      await s3.send(
        new DeleteObjectCommand({ Bucket: OPERATIONS_BUCKET, Key: key, VersionId: versionId }),
      );
    }
  });

  it('answers every version and delete marker of the versioned bucket across pages', async () => {
    const key = `deletion-journal/${uuidv7()}/versions-test`;
    await operations().put(key, BYTES, 'application/pdf');
    await operations().put(key, Buffer.from('second'), 'application/pdf');
    await operations().delete(key);

    // One entry a page: a listing that drops a page marker repeats or stops at the first page.
    const versions = await operations().listVersions(key, 1);
    versionIds.push(...versions.map(({ versionId }) => ({ key, versionId })));

    expect(versions).toHaveLength(3);
    expect(versions.every((version) => version.key === key)).toBe(true);
    expect(versions.filter((version) => version.isDeleteMarker)).toHaveLength(1);
    expect(new Set(versions.map((version) => version.versionId)).size).toBe(3);
  });

  it('answers one entry per key, with the version ID null, in the unversioned attachments bucket', async () => {
    const key = `attachments/cards/${uuidv7()}/${uuidv7()}`;
    await put(key);
    await put(key);

    const versions = await storage().listVersions(key);

    expect(versions).toEqual([{ key, versionId: 'null', isDeleteMarker: false }]);
  });
});

describe('a put with retainUntil', () => {
  it('locks the stored version in governance mode until that time', async () => {
    const key = `deletion-journal/${uuidv7()}/retention-test`;
    const retainUntil = new Date(Date.now() + 90_000);
    await operations().put(key, BYTES, 'application/pdf', {
      lock: { mode: 'GOVERNANCE', retainUntil },
    });
    const [version] = await operations().listVersions(key);
    const s3 = appGet(S3Client);

    const { Retention } = await s3.send(
      new GetObjectRetentionCommand({
        Bucket: OPERATIONS_BUCKET,
        Key: key,
        VersionId: version?.versionId,
      }),
    );

    expect(Retention?.Mode).toBe('GOVERNANCE');
    // S3 keeps the time to the second.
    const stored = Retention?.RetainUntilDate?.getTime() ?? 0;
    expect(Math.abs(stored - retainUntil.getTime())).toBeLessThan(1000);
    await s3.send(
      new DeleteObjectCommand({
        Bucket: OPERATIONS_BUCKET,
        Key: key,
        VersionId: version?.versionId,
        BypassGovernanceRetention: true,
      }),
    );
  });
});
