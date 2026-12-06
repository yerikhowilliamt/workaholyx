// The storage adapter against the Compose MinIO (System Design §5.2, §5.4.1): the success path of
// every operation the attachment routes and the cleanup jobs build on. A put stores the exact
// bytes and type, a copy repeats them at another key, a ranged get answers the bytes asked for
// with S3's Content-Range, a head answers the length and type, and a delete removes the object and succeeds for a key with none.
// Failures and time limits are proven against a stub provider in storage-faults.int-spec.ts.
import { uuidv7 } from '../../src/common/ids/uuidv7';
import {
  StorageService,
  StorageUnavailable,
  type StoredObject,
} from '../../src/common/storage/storage.service';
import { appGet, setupGovernanceApp } from '../support/governance-app';

setupGovernanceApp();

const storage = (): StorageService => appGet(StorageService);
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
