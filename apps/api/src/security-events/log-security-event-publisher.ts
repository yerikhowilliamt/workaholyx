import { Injectable, Logger } from '@nestjs/common';

import { type SecurityEvent, securityEventRecord } from './security-event.js';
import { SecurityEventPublisher } from './security-event-publisher.js';

/**
 * Local adapter (B1.7): one structured log line per event, identifiers and
 * times only. It stands in for the security journal until B5 adds the S3
 * adapter; a log line is not a durable journal.
 */
@Injectable()
export class LogSecurityEventPublisher extends SecurityEventPublisher {
  private readonly logger = new Logger('SecurityEvents');

  publish(event: SecurityEvent): Promise<void> {
    this.logger.log({ securityEvent: securityEventRecord(event) }, 'Security event');
    return Promise.resolve();
  }
}
