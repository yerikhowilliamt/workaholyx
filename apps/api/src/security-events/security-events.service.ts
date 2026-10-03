import { Injectable, Logger } from '@nestjs/common';

import type { Transaction } from '../database/transaction.js';
import type { SecurityEvent } from './security-event.js';
import { publishAfterCommit, SecurityEventPublisher } from './security-event-publisher.js';

/** What commands inject: `publishAfterCommit` bound to the configured publisher. */
@Injectable()
export class SecurityEvents {
  private readonly logger = new Logger('SecurityEvents');

  constructor(private readonly publisher: SecurityEventPublisher) {}

  /** See `publishAfterCommit`: published only after `tx` commits; failures are logged. */
  publishAfterCommit(tx: Transaction, event: SecurityEvent): void {
    publishAfterCommit(tx, this.publisher, event, this.logger);
  }
}
