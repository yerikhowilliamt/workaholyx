import { Logger, type LoggerService } from '@nestjs/common';

import type { Transaction } from '../database/transaction.js';
import { parseSecurityEvent, type SecurityEvent } from './security-event.js';

/**
 * Where security events go (System Design §5.4.4). Injected by this class as
 * its token. B1.7 provides a log adapter (`LogSecurityEventPublisher`); B5
 * adds the S3 security-journal adapter without changing any caller.
 */
export abstract class SecurityEventPublisher {
  /** Called after the change committed. A rejection never undoes the change. */
  abstract publish(event: SecurityEvent): Promise<void>;
}

const defaultLogger = new Logger('SecurityEvents');

/**
 * Registers `event` to be published after `tx` commits, and never earlier: a
 * rolled-back transaction publishes nothing. The event is validated now, so an
 * invalid event fails the command inside its transaction (a programming error)
 * instead of being lost after commit. A publish failure is logged at error
 * level with the event's type and identifiers and does not change the
 * committed outcome; the restore protocol's unconditional steps cover a lost
 * entry (§5.4.4).
 */
export function publishAfterCommit(
  tx: Transaction,
  publisher: SecurityEventPublisher,
  event: SecurityEvent,
  logger: Pick<LoggerService, 'error'> = defaultLogger,
): void {
  const parsed = parseSecurityEvent(event);
  tx.afterCommit(async () => {
    try {
      await publisher.publish(parsed);
    } catch (error) {
      // The error's name only: a message could quote a value.
      logger.error(
        {
          eventType: parsed.type,
          userId: parsed.userId,
          errorName: error instanceof Error ? error.name : typeof error,
        },
        'Security event publish failed after commit',
      );
    }
  });
}
