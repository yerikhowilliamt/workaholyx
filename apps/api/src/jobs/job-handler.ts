import { Injectable } from '@nestjs/common';

import type { JobType } from '../generated/prisma/client.js';

/** What a handler receives for one claimed attempt. */
export interface JobContext {
  readonly id: string;
  readonly type: JobType;
  /** Validated at enqueue; a handler parses it again with its type's schema. */
  readonly payload: unknown;
  /** 1-based attempt number of this run. */
  readonly attempt: number;
  /**
   * The claim's lease generation. A handler that records an effect in the
   * database must include `WHERE lease_generation = <this>` on the job row in
   * the same statement or transaction (System Design §4.8.3 "Jobs").
   */
  readonly leaseGeneration: bigint;
}

/**
 * Runs one job type. Jobs are at least once (System Design §4.7): a handler
 * may run again after a crash, a lost result or a reclaimed lease, so every
 * handler MUST be idempotent: it re-reads current state, checks whether its
 * effect is still wanted, and uses stable provider keys where they exist. A
 * handler runs outside any database transaction and signals failure by
 * throwing; the runner records the result.
 */
export interface JobHandler {
  readonly type: JobType;
  handle(job: JobContext): Promise<void>;
}

/** The handlers of this process, one per job type. Modules register theirs at init. */
@Injectable()
export class JobHandlerRegistry {
  private readonly handlers = new Map<JobType, JobHandler>();

  register(handler: JobHandler): void {
    if (this.handlers.has(handler.type)) {
      throw new Error(`A handler for ${handler.type} is already registered`);
    }
    this.handlers.set(handler.type, handler);
  }

  get(type: JobType): JobHandler | undefined {
    return this.handlers.get(type);
  }
}

/** A claimed job whose type has no registered handler; it fails like any error. */
export class MissingJobHandlerError extends Error {
  override readonly name = 'MissingJobHandlerError';
}
