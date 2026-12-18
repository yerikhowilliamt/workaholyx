// The security journal's writer against the Compose MinIO (System Design §5.4.1, §5.4.4): one
// entry per event at `security-journal/{yyyy-mm-dd}/{eventId}` in the operations bucket, its body
// the type, the time and the IDs that apply and nothing else, with no Object Lock (the backup
// lifecycle may expire it). A put that fails or does not answer within 2 s leaves one
// `security_journal.write_failed` line naming the type only, is sent once, and `record` resolves
// all the same; the other events of the call are still written.
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { DeleteObjectCommand, GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { ApiLogger, createJsonLogger } from '../../src/common/logging/logger.module';
import { SecurityJournal, type SecurityEvent } from '../../src/common/storage/security-journal';
import {
  DEFAULT_STORAGE_TIME_LIMITS,
  OperationsStorage,
  StorageUnavailable,
} from '../../src/common/storage/storage.service';
import { appGet, logged, logMark, setupGovernanceApp } from '../support/governance-app';

setupGovernanceApp();

const BUCKET = process.env.S3_BUCKET_OPERATIONS ?? '';
// The writer's time limit (a security setting), written out here and not imported.
const LIMIT_MS = 2_000;
/** How much later than its limit a call may end on a loaded machine. */
const OVERRUN_MS = 500;
const KEY =
  /^security-journal\/(\d{4}-\d{2}-\d{2})\/([0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;
/** The fields every log line carries, besides those of its event. */
const LOG_FIELDS = ['level', 'msg', 'pid', 'service', 'time', 'requestId'];

const journal = (): SecurityJournal => appGet(SecurityJournal);
const operations = (): OperationsStorage => appGet(OperationsStorage);
const s3 = (): S3Client => appGet(S3Client);
const written: { key: string; versionId: string }[] = [];

/** Calls the real put and records the key of each journal entry it was asked to write. */
function recordPuts(): string[] {
  const keys: string[] = [];
  const real = operations().put.bind(operations());
  jest.spyOn(operations(), 'put').mockImplementation((key, ...rest) => {
    keys.push(key);
    return real(key, ...rest);
  });
  return keys;
}

async function stored(key: string): Promise<{ body: Record<string, unknown>; type?: string }> {
  const answer = await s3().send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
  if (answer.VersionId !== undefined) written.push({ key, versionId: answer.VersionId });
  const text = (await answer.Body?.transformToString()) ?? '';
  return { body: JSON.parse(text) as Record<string, unknown>, type: answer.ContentType };
}

afterAll(async () => {
  // No bypass header: an entry without Object Lock is deleted as any object is.
  for (const { key, versionId } of written) {
    await s3().send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key, VersionId: versionId }));
  }
});

it('writes one entry under the day of its time, with the type, the time and the IDs given', async () => {
  const event: SecurityEvent = {
    type: 'MEMBERSHIP_ENDED',
    userId: uuidv7(),
    organizationId: uuidv7(),
    workspaceId: uuidv7(),
    membershipId: uuidv7(),
  };
  const keys = recordPuts();
  const before = Date.now();

  await journal().record([event]);

  const after = Date.now();
  expect(keys).toHaveLength(1);
  const [key] = keys as [string];
  const [, day, eventId] = KEY.exec(key) ?? [];
  const { body, type } = await stored(key);
  expect(type).toBe('application/json');
  expect(Object.keys(body).sort()).toEqual(
    ['membershipId', 'occurredAt', 'organizationId', 'type', 'userId', 'workspaceId'].sort(),
  );
  expect(body).toMatchObject(event);
  const occurredAt = new Date(String(body.occurredAt));
  expect(body.occurredAt).toBe(occurredAt.toISOString());
  expect(occurredAt.getTime()).toBeGreaterThanOrEqual(before);
  expect(occurredAt.getTime()).toBeLessThanOrEqual(after);
  expect(day).toBe(occurredAt.toISOString().slice(0, 10));
  expect(eventId).toBeDefined();
});

it('leaves out the IDs that do not apply, and writes each event of a call as its own entry', async () => {
  const userId = uuidv7();
  const sessions = [uuidv7(), uuidv7()];
  const keys = recordPuts();

  await journal().record([
    { type: 'PASSWORD_CHANGED', userId },
    ...sessions.map((sessionId): SecurityEvent => ({ type: 'SESSION_REVOKED', userId, sessionId })),
  ]);

  expect(new Set(keys).size).toBe(3);
  const bodies = await Promise.all(keys.map(async (key) => (await stored(key)).body));
  const shapes = bodies.map((body) => {
    const shape = { ...body };
    delete shape.occurredAt;
    return shape;
  });
  expect(shapes).toEqual(
    expect.arrayContaining([
      { type: 'PASSWORD_CHANGED', userId },
      ...sessions.map((sessionId) => ({ type: 'SESSION_REVOKED', userId, sessionId })),
    ]),
  );
  expect(shapes).toHaveLength(3);
});

it('writes with no Object Lock retention', async () => {
  const keys = recordPuts();
  const put = jest.spyOn(operations(), 'put');

  await journal().record([{ type: 'GOOGLE_LINKED', userId: uuidv7() }]);

  expect(put).toHaveBeenCalledTimes(1);
  expect(put.mock.calls[0]?.[3]).toEqual({ limitMs: LIMIT_MS });
  const [key] = keys as [string];
  const answer = await s3().send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
  expect(answer.ObjectLockMode).toBeUndefined();
  expect(answer.ObjectLockRetainUntilDate).toBeUndefined();
  // The afterAll delete, without the bypass header, removes it for good.
  if (answer.VersionId !== undefined) written.push({ key, versionId: answer.VersionId });
});

it('logs a failed write with its type only, does not retry it, and still writes the others', async () => {
  const keys: string[] = [];
  const put = operations().put.bind(operations());
  jest.spyOn(operations(), 'put').mockImplementation((key, body, type, options) => {
    keys.push(key);
    const text = body.toString('utf8');
    return text.includes('PASSWORD_RESET')
      ? Promise.reject(new StorageUnavailable('FAILED'))
      : put(key, body, type, options);
  });
  const userId = uuidv7();
  const sessionId = uuidv7();
  const from = logMark();

  await expect(
    journal().record([
      { type: 'PASSWORD_RESET', userId },
      { type: 'SESSION_REVOKED', userId, sessionId },
    ]),
  ).resolves.toBeUndefined();

  expect(keys).toHaveLength(2);
  const lines = logged('security_journal.write_failed', from);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({ level: 50, type: 'PASSWORD_RESET' });
  expect(
    Object.keys(lines[0] ?? {})
      .filter((field) => !LOG_FIELDS.includes(field))
      .sort(),
  ).toEqual(['event', 'type']);
  const bodies = await Promise.all(
    keys.map(async (key) => {
      try {
        return (await stored(key)).body;
      } catch {
        return null;
      }
    }),
  );
  expect(bodies.filter((body) => body !== null)).toEqual([
    expect.objectContaining({ type: 'SESSION_REVOKED', userId, sessionId }),
  ]);
});

describe('against a provider that never answers', () => {
  let server: Server;
  let requests = 0;
  const sockets = new Set<Socket>();
  const transcript: string[] = [];

  beforeAll(async () => {
    server = createServer(() => {
      requests += 1;
    });
    server.on('connection', (socket: Socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  afterAll(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  });

  beforeEach(() => {
    requests = 0;
    transcript.length = 0;
  });

  /** Records `events` through a journal whose provider never answers; returns how long it took. */
  async function recordAgainstSilence(events: readonly SecurityEvent[]): Promise<number> {
    const { port } = server.address() as AddressInfo;
    const logger = new ApiLogger(createJsonLogger({ write: (line) => transcript.push(line) }));
    const client = new S3Client({
      region: 'us-east-1',
      endpoint: `http://127.0.0.1:${String(port)}`,
      forcePathStyle: true,
      credentials: { accessKeyId: 'fake-access-key', secretAccessKey: 'fake-secret-key' },
      maxAttempts: 1,
    });
    // The adapter's own limits, so only the journal's limit can end the call within 2 s.
    const stub = new OperationsStorage(client, BUCKET, DEFAULT_STORAGE_TIME_LIMITS, logger);
    const started = Date.now();
    await new SecurityJournal(stub, logger).record(events);
    const elapsed = Date.now() - started;
    client.destroy();
    return elapsed;
  }

  const failedTypes = (): unknown[] =>
    transcript
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.event === 'security_journal.write_failed')
      .map((line) => line.type);

  it('gives up after 2 s, not the 10 s of a put, sends the put once and logs the type only', async () => {
    const userId = uuidv7();

    const elapsed = await recordAgainstSilence([{ type: 'PASSWORD_CHANGED', userId }]);

    expect(elapsed).toBeGreaterThanOrEqual(LIMIT_MS - 50);
    expect(elapsed).toBeLessThan(LIMIT_MS + OVERRUN_MS);
    expect(requests).toBe(1);
    expect(failedTypes()).toEqual(['PASSWORD_CHANGED']);
    expect(transcript.join('\n')).not.toContain(userId);
  });

  it('waits one limit for all the events of a call, not one limit per event', async () => {
    const userId = uuidv7();
    const organizationId = uuidv7();
    // An organization removal with a cascade of two workspace episodes.
    const events: SecurityEvent[] = [
      { type: 'MEMBERSHIP_ENDED', userId, organizationId, membershipId: uuidv7() },
      ...[uuidv7(), uuidv7()].map((workspaceId): SecurityEvent => ({
        type: 'MEMBERSHIP_ENDED',
        userId,
        organizationId,
        workspaceId,
        membershipId: uuidv7(),
      })),
    ];

    const elapsed = await recordAgainstSilence(events);

    expect(elapsed).toBeGreaterThanOrEqual(LIMIT_MS - 50);
    expect(elapsed).toBeLessThan(LIMIT_MS + OVERRUN_MS);
    expect(requests).toBe(3);
    expect(failedTypes()).toEqual(['MEMBERSHIP_ENDED', 'MEMBERSHIP_ENDED', 'MEMBERSHIP_ENDED']);
  });
});
