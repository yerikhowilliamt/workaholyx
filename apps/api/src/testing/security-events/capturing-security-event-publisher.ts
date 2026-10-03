// Test-only SecurityEventPublisher (B1.7): records every published event and
// can be told to fail, for the "a failing adapter does not fail the command"
// tests.
import type { SecurityEvent } from '../../security-events/security-event.js';
import { SecurityEventPublisher } from '../../security-events/security-event-publisher.js';

/** The error a scripted failure throws. */
export class FakePublishError extends Error {
  override readonly name = 'FakePublishError';
}

export class CapturingSecurityEventPublisher extends SecurityEventPublisher {
  /** Events published successfully, in order. */
  readonly events: SecurityEvent[] = [];
  /** Every call, including failed ones. */
  attempts = 0;
  private failing = false;

  /** While true, every publish rejects with a FakePublishError after being counted. */
  failAll(failing = true): void {
    this.failing = failing;
  }

  publish(event: SecurityEvent): Promise<void> {
    this.attempts += 1;
    if (this.failing) {
      return Promise.reject(new FakePublishError(`journal unavailable for user ${event.userId}`));
    }
    this.events.push(event);
    return Promise.resolve();
  }

  clear(): void {
    this.events.length = 0;
    this.attempts = 0;
    this.failing = false;
  }
}
