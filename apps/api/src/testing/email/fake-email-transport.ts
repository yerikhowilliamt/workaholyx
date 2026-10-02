// Test-only EmailTransport (B1.4): records every attempt and can fail the next
// sends, for fault-injection tests of the SEND_EMAIL job.
import type { EmailMessage, EmailTransport } from '../../email/email-transport.js';

/** The error a scripted failure throws, shaped like a network error. */
export class FakeTransportError extends Error {
  override readonly name = 'FakeTransportError';
  readonly code = 'ECONNRESET';
}

export class FakeEmailTransport implements EmailTransport {
  /** Every send attempt, accepted or not, in order. */
  readonly attempts: EmailMessage[] = [];
  /** The messages the "server" accepted. */
  readonly sent: EmailMessage[] = [];
  private failures = 0;

  /** The next `count` sends fail after being attempted. */
  failNext(count: number): void {
    this.failures = count;
  }

  send(message: EmailMessage): Promise<void> {
    this.attempts.push(message);
    if (this.failures > 0) {
      this.failures -= 1;
      return Promise.reject(
        new FakeTransportError(`connection reset while sending to ${message.to}`),
      );
    }
    this.sent.push(message);
    return Promise.resolve();
  }
}
