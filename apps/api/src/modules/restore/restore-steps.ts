import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../common/database/prisma.service';
import { runInTransaction } from '../../common/database/transaction';
import { ApiLogger } from '../../common/logging/logger.module';
import { OperationsStorage } from '../../common/storage/storage.service';
import { JournalUnreadable, readJournals, type JournalEntry } from './journal-reader';
import { OwnerStop, replayRevocations } from './security-replay';

// The restore reconciliation's step list (System Design §5.3 steps 5 and 6, §5.4.4), run once by
// `node dist/restore.js` after a database restore, with the API and the worker stopped.
// Each stop has its own exit code; the runbook starts the API and the worker only after exit 0.
// Every step is idempotent, so the operator runs the tool again after fixing a stop:
//
//   0  list both journals and read the security events of the replay window (exit 2 if not);
//   1  one transaction, committed whatever follows: every session revoked, every pending
//      invitation INVALIDATED, every unconsumed auth token expired, every SEND_EMAIL job that could
//      still send (RUNNING too: its lease expires and it is claimed again) DEAD;
//   2  the revocations replayed (security-replay.ts), exit 3 if a scope would lose its owner;
//   3  in the same transaction as 2, the password of each person with a password event in the
//      window requires a reset, so the old password cannot sign in.
//
// The window starts one hour before the snapshot's finish time (§5.4.4 step 2), which covers the
// drift between the process clock that stamps an entry and the database clock of the backup.
// Logs hold counts, codes, times and IDs only.

/** The tool's exit codes, the contract with the runbook. 4 is reserved for step 4 (attachments). */
export const EXIT = {
  DONE: 0,
  FAILED: 1,
  JOURNAL_UNREADABLE: 2,
  OWNER_STOP: 3,
} as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/** System Design §5.4.4 step 2: the replay starts at the snapshot minus one hour. */
export const REPLAY_MARGIN_MS = 3_600_000;

// ISO 8601 in UTC, extended (`2026-12-18T09:57:12.123456Z`) or basic as in a backup's key
// (`20261218T095712.123456Z`), with at most microseconds.
const SNAPSHOT_TIME = /^(\d{4})-?(\d{2})-?(\d{2})T(\d{2}):?(\d{2}):?(\d{2})(?:\.(\d{1,6}))?Z$/;

/**
 * The snapshot's finish time from the operator's argument, or undefined when it is not a valid UTC
 * time. A fraction below a millisecond rounds up: a later finish time can only move the window
 * later, which the one-hour margin covers, while an earlier one would be a time the backup has not
 * reached.
 */
export function parseSnapshotTime(value: string | undefined): Date | undefined {
  const match = SNAPSHOT_TIME.exec(value ?? '');
  if (match === null) return undefined;
  const whole = `${match.slice(1, 4).join('-')}T${match.slice(4, 7).join(':')}`;
  const fraction = match[7] ?? '';
  const ms = Date.parse(`${whole}Z`);
  // Date.parse accepts some impossible dates (February 30) by rolling over; refuse them.
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 19) !== whole) return undefined;
  return new Date(ms + Math.ceil(Number(fraction.padEnd(6, '0')) / 1000));
}

@Injectable()
export class RestoreSteps {
  constructor(
    private readonly prisma: PrismaService,
    private readonly operations: OperationsStorage,
    private readonly logger: ApiLogger,
  ) {}

  /** Runs steps 0 to 3 for a backup whose snapshot finished at `snapshotFinishedAt`. */
  async run(snapshotFinishedAt: Date): Promise<ExitCode> {
    const [clock] = await this.prisma.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
    if (clock === undefined || snapshotFinishedAt > clock.now) {
      this.log('error', 'restore.refused', { code: 'SNAPSHOT_IN_FUTURE' });
      return EXIT.FAILED;
    }
    const replayFrom = new Date(snapshotFinishedAt.getTime() - REPLAY_MARGIN_MS);
    this.log('info', 'restore.started', {
      snapshotFinishedAt: snapshotFinishedAt.toISOString(),
      replayFrom: replayFrom.toISOString(),
    });

    let entries: readonly JournalEntry[];
    try {
      const journals = await readJournals(this.operations, replayFrom);
      entries = journals.security;
      this.log('info', 'restore.journals_read', {
        securityEntries: entries.length,
        deletionEntries: journals.deletionKeys.length,
      });
    } catch (error: unknown) {
      if (!(error instanceof JournalUnreadable)) throw error;
      this.log('error', 'restore.stopped', {
        code: 'JOURNAL_UNREADABLE',
        reason: error.reason,
      });
      return EXIT.JOURNAL_UNREADABLE;
    }

    const invalidated = await this.invalidate();
    this.log('info', 'restore.invalidated', invalidated);

    try {
      const replayed = await runInTransaction(
        this.prisma,
        async (context) => ({
          ...(await replayRevocations(context, entries)),
          passwordResets: await context.tx.$executeRaw`
            UPDATE password_credentials SET requires_reset = true, updated_at = now()
             WHERE user_id = ANY(${passwordUsers(entries)}::uuid[]) AND NOT requires_reset`,
        }),
        { label: 'restore.replay' },
      );
      this.log('info', 'restore.replayed', replayed);
    } catch (error: unknown) {
      if (!(error instanceof OwnerStop)) throw error;
      this.log('error', 'restore.stopped', {
        code: 'OWNER_STOP',
        organizationIds: error.organizationIds,
        workspaceIds: error.workspaceIds,
      });
      return EXIT.OWNER_STOP;
    }
    this.log('info', 'restore.finished', {});
    return EXIT.DONE;
  }

  /** Step 1: one transaction; each count is the rows it changed, 0 on a second run. */
  private invalidate() {
    return runInTransaction(
      this.prisma,
      async ({ tx }) => ({
        sessions: await tx.$executeRaw`
          UPDATE sessions SET revoked_at = now() WHERE revoked_at IS NULL`,
        invitations: await tx.$executeRaw`
          UPDATE invitations SET status = 'INVALIDATED', closed_at = now()
           WHERE status = 'PENDING'`,
        // Every check of a token's use requires `expires_at > now()`.
        authTokens: await tx.$executeRaw`
          UPDATE auth_tokens SET expires_at = now()
           WHERE consumed_at IS NULL AND expires_at > now()`,
        emailJobs: await tx.$executeRaw`
          UPDATE jobs SET status = 'DEAD', lease_owner = NULL, lease_expires_at = NULL,
                          completed_at = now(), last_error = 'RESTORE_CANCELLED'
           WHERE type = 'SEND_EMAIL' AND status IN ('PENDING', 'FAILED_RETRYABLE', 'RUNNING')`,
      }),
      { label: 'restore.invalidate' },
    );
  }

  private log(level: 'info' | 'error', event: string, fields: Record<string, unknown>): void {
    this.logger.write(level, { event, ...fields }, 'Restore reconciliation');
  }
}

/** The people with a password change or reset in the window (§5.4.4 step 3). */
function passwordUsers(entries: readonly JournalEntry[]): string[] {
  return [
    ...new Set(
      entries
        .filter((entry) => entry.type === 'PASSWORD_CHANGED' || entry.type === 'PASSWORD_RESET')
        .map((entry) => entry.userId),
    ),
  ];
}
