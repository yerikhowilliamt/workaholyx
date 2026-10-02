// Test support for the jobs table (B1.2, B1.3): a payload schema registry for
// job types that have no production schema yet, and a scan that every job row
// written carries identifiers only (ERD §2.7).
import { expect } from '@jest/globals';
import { z } from 'zod';

import type { PrismaClient } from '../../database/prisma-client.js';
import type { Transaction } from '../../database/transaction.js';
import { runInTransaction } from '../../database/transaction.js';
import { uuidv7 } from '../../database/uuidv7.js';
import { enqueueJob, type EnqueueJobInput } from '../../jobs/enqueue-job.js';
import type { JobPayloadSchemas } from '../../jobs/job-payloads.js';

/** A test-only schema on a real job type; its production schema arrives in B2. */
export const TEST_JOB_SCHEMAS: JobPayloadSchemas = {
  CLEAN_UPLOAD_ATTEMPT: z.strictObject({ uploadAttemptId: z.uuid(), cardId: z.uuid() }),
};

/** Enqueues one CLEAN_UPLOAD_ATTEMPT test job in its own transaction and returns its ID. */
export async function enqueueTestJob(
  db: PrismaClient,
  overrides: Partial<Omit<EnqueueJobInput, 'type' | 'payload'>> = {},
): Promise<string> {
  const job = await runInTransaction(db, (tx: Transaction) =>
    enqueueJob(
      tx,
      {
        type: 'CLEAN_UPLOAD_ATTEMPT',
        payload: { uploadAttemptId: uuidv7(), cardId: uuidv7() },
        idempotencyKey: `CLEAN_UPLOAD_ATTEMPT:${uuidv7()}`,
        ...overrides,
      },
      { schemas: TEST_JOB_SCHEMAS },
    ),
  );
  return job.id;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LITERAL = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * Every job payload in the database is a flat object of UUIDs and UPPER_SNAKE
 * literals. Written independently of the production guard on purpose.
 */
export async function expectOnlyIdentifierPayloads(db: PrismaClient): Promise<void> {
  const rows = await db.$queryRaw<{ payload: unknown }[]>`SELECT payload FROM jobs`;
  for (const { payload } of rows) {
    expect(typeof payload === 'object' && payload !== null && !Array.isArray(payload)).toBe(true);
    for (const value of Object.values(payload as Record<string, unknown>)) {
      expect(typeof value === 'string' && (UUID.test(value) || LITERAL.test(value))).toBe(true);
    }
  }
}
