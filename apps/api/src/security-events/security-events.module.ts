import { Module } from '@nestjs/common';

import { LogSecurityEventPublisher } from './log-security-event-publisher.js';
import { SecurityEventPublisher } from './security-event-publisher.js';
import { SecurityEvents } from './security-events.service.js';

/**
 * Security events (B1.7, System Design §5.4.4). Tests replace the
 * `SecurityEventPublisher` provider with the capturing adapter in
 * `src/testing/security-events/`.
 */
@Module({
  providers: [
    { provide: SecurityEventPublisher, useClass: LogSecurityEventPublisher },
    SecurityEvents,
  ],
  exports: [SecurityEventPublisher, SecurityEvents],
})
export class SecurityEventsModule {}
