import { Injectable } from '@nestjs/common';
import { uuidv7 } from '../ids/uuidv7';
import { ApiLogger } from '../logging/logger.module';
import { OperationsStorage } from './storage.service';

// The security journal (System Design §5.4.1, §5.4.4): one small object per event that removes or
// changes access, in the operations bucket under `security-journal/{yyyy-mm-dd}/{eventId}`. A
// restore replays the revocations it lists, so access ended after the backup's snapshot is not
// revived. Written after COMMIT and outside the transaction:
//
//   afterCommit(() => this.journal.record([{ type: 'PASSWORD_CHANGED', userId }]));
//
// A write that fails or reaches its 2 s limit leaves one `security_journal.write_failed` line
// naming the type and is not retried: the command has committed and answers as it would without
// the journal. A missing entry is covered by the unconditional invalidation of a restore (§5.4.4
// step 1). The entry has no Object Lock, so the backup lifecycle can expire it.
//
// An entry holds the event's type, its time and the IDs that apply: never a secret, a hash, a
// token or any text a user wrote (§7.4).

/** The types of System Design §5.4.4's events; a grant has none. */
export type SecurityEventType =
  | 'MEMBERSHIP_ENDED'
  | 'MEMBERSHIP_DEACTIVATED'
  | 'REVIEWER_REVOKED'
  | 'PASSWORD_CHANGED'
  | 'PASSWORD_RESET'
  | 'GOOGLE_LINKED'
  | 'SESSION_REVOKED';

/** One event; `userId` is the person whose access changed, not the actor. */
export interface SecurityEvent {
  readonly type: SecurityEventType;
  readonly userId: string;
  readonly organizationId?: string;
  readonly workspaceId?: string;
  /** The organization or workspace episode the event ended, suspended or changed. */
  readonly membershipId?: string;
  readonly sessionId?: string;
}

/**
 * Security setting, not a System Design §6.2 value: a command waits at most this long for its
 * journal after COMMIT.
 */
export const SECURITY_JOURNAL_PUT_MS = 2_000;

/** The key of an event; the date is the UTC day of `occurredAt`. */
export const securityEventKey = (occurredAt: Date, eventId: string): string =>
  `security-journal/${occurredAt.toISOString().slice(0, 10)}/${eventId}`;

@Injectable()
export class SecurityJournal {
  constructor(
    private readonly operations: OperationsStorage,
    private readonly logger: ApiLogger,
  ) {}

  /**
   * Writes each event as its own entry, all at once, and resolves when every write has ended.
   * Never rejects: a failed write is logged with its type only.
   */
  async record(events: readonly SecurityEvent[]): Promise<void> {
    await Promise.all(events.map((event) => this.write(event)));
  }

  private async write(event: SecurityEvent): Promise<void> {
    // The process clock after COMMIT: never before the change, up to a clock's drift, which the
    // replay window of a restore (snapshot minus one hour) covers.
    const occurredAt = new Date();
    const body = { ...event, occurredAt: occurredAt.toISOString() };
    try {
      await this.operations.put(
        securityEventKey(occurredAt, uuidv7()),
        Buffer.from(JSON.stringify(body), 'utf8'),
        'application/json',
        { limitMs: SECURITY_JOURNAL_PUT_MS },
      );
    } catch {
      this.logger.write(
        'error',
        { event: 'security_journal.write_failed', type: event.type },
        'Security journal entry not written',
      );
    }
  }
}
