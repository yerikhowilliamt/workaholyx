import { HeadBucketCommand, type S3Client } from '@aws-sdk/client-s3';

import type { PrismaClient } from '../database/prisma-client.js';
import type { Severity } from './readiness.js';

/** A dependency check: resolves when the dependency answers, rejects otherwise. */
export interface DependencyProbe {
  readonly name: string;
  readonly severity: Severity;
  /** Must reject when `signal` aborts (the caller enforces the timeout). */
  check(signal: AbortSignal): Promise<unknown>;
}

/** PostgreSQL answers a query: the application can serve a board (System Design §7.4). */
export function databaseProbe(prisma: PrismaClient): DependencyProbe {
  return {
    name: 'database',
    severity: 'required',
    // Prisma cannot cancel a query; the service's timeout stops waiting for it.
    check: () => prisma.$queryRaw`SELECT 1`,
  };
}

/**
 * The attachments bucket answers a HEAD request. Needs `s3:ListBucket` on that
 * bucket only. Degraded, not required: S3 failing prevents upload finalization,
 * not serving a board (System Design §8.2).
 */
export function storageProbe(s3: S3Client, bucket: string): DependencyProbe {
  return {
    name: 'storage',
    severity: 'degraded',
    check: (signal) => s3.send(new HeadBucketCommand({ Bucket: bucket }), { abortSignal: signal }),
  };
}
