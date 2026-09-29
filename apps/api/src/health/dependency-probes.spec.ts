import { S3Client } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';

import { createPrismaClient } from '../database/prisma-client.js';
import { FakeS3Server } from '../testing/health/fake-s3-server.js';
import { databaseProbe, storageProbe } from './dependency-probes.js';

// Fault injection against a fake S3 endpoint (System Design §9.2, external
// effects). The bounded wait for a silent server is the service's timeout
// (readiness.service.ts), covered in health.spec.ts.
const fake = new FakeS3Server();
let s3: S3Client;

beforeAll(async () => {
  const endpoint = await fake.start();
  s3 = new S3Client({
    region: 'us-east-1',
    endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: 'fake_access_key', secretAccessKey: 'fake_secret_key' },
    maxAttempts: 1,
  });
});

afterAll(async () => {
  s3.destroy();
  await fake.stop();
});

beforeEach(() => {
  fake.mode = 'ok';
  fake.requests = [];
});

describe('storageProbe', () => {
  it('is degraded-only and asks with HEAD for the attachments bucket, nothing else', async () => {
    const probe = storageProbe(s3, 'fake-bucket');
    expect(probe).toMatchObject({ name: 'storage', severity: 'degraded' });
    await expect(probe.check(new AbortController().signal)).resolves.toBeDefined();
    expect(fake.requests).toEqual([{ method: 'HEAD', url: '/fake-bucket/' }]);
  });

  it.each(['forbidden', 'not-found', 'server-error', 'drop'] as const)(
    'rejects when the endpoint answers %s',
    async (mode) => {
      fake.mode = mode;
      await expect(
        storageProbe(s3, 'fake-bucket').check(new AbortController().signal),
      ).rejects.toBeInstanceOf(Error);
    },
  );

  it('rejects when the endpoint hangs and the caller aborts', async () => {
    fake.mode = 'hang';
    const controller = new AbortController();
    const result = storageProbe(s3, 'fake-bucket').check(controller.signal);
    setTimeout(() => {
      controller.abort();
    }, 50);
    await expect(result).rejects.toBeInstanceOf(Error);
  });
});

describe('databaseProbe', () => {
  it('rejects when nothing listens at the database address', async () => {
    // Port 1 on loopback: connection refused, from the real driver.
    const prisma = createPrismaClient('postgres://fake_user:fake_password@127.0.0.1:1/fake_db');
    try {
      await expect(
        databaseProbe(prisma).check(new AbortController().signal),
      ).rejects.toBeInstanceOf(Error);
    } finally {
      await prisma.$disconnect();
    }
  });
});
