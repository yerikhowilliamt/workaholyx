// The SMTP adapter against the Compose Mailpit over real SMTP (B1.4). The test
// sends one message to a unique address, then reads it back from Mailpit's
// HTTP API. Polling bounds the wait for Mailpit to store the message; nothing
// is aged by sleeping.
import { describe, expect, it } from '@jest/globals';

import { TUNING_VALUES_V1 } from '../config/tuning-values.js';
import { uuidv7 } from '../database/uuidv7.js';
import { mailpitPorts } from '../testing/integration/service-endpoints.js';
import { SmtpEmailTransport } from './smtp-email-transport.js';

const TIMEOUT_MS = 30_000;

interface MailpitSummary {
  ID: string;
  MessageID: string;
  Subject: string;
}

async function findByRecipient(httpPort: number, address: string): Promise<MailpitSummary> {
  const deadline = Date.now() + 10_000;
  const query = encodeURIComponent(`to:"${address}"`);
  for (;;) {
    const response = await fetch(
      `http://127.0.0.1:${String(httpPort)}/api/v1/search?query=${query}`,
    );
    const body = (await response.json()) as { messages: MailpitSummary[] };
    const found = body.messages[0];
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error('Mailpit never stored the message');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('SmtpEmailTransport', () => {
  it(
    'delivers a plain-text message to Mailpit over SMTP',
    async () => {
      const ports = mailpitPorts();
      const transport = new SmtpEmailTransport(
        { smtpHost: '127.0.0.1', smtpPort: ports.smtp, from: 'no-reply@workaholyx.test' },
        TUNING_VALUES_V1.email,
      );
      const id = uuidv7();
      const to = `smtp-test-${id}@example.test`;
      const link = `https://app.workaholyx.test/verify-email#token=fake-${id}`;
      try {
        await transport.send({
          to,
          subject: `SMTP adapter test ${id}`,
          text: `Use this link:\n\n${link}\n`,
          messageId: `<send-email.${id}@workaholyx.test>`,
        });

        const summary = await findByRecipient(ports.http, to);
        expect(summary.Subject).toBe(`SMTP adapter test ${id}`);
        expect(summary.MessageID).toBe(`send-email.${id}@workaholyx.test`);
        const message = (await (
          await fetch(`http://127.0.0.1:${String(ports.http)}/api/v1/message/${summary.ID}`)
        ).json()) as { Text: string; From: { Address: string } };
        expect(message.From.Address).toBe('no-reply@workaholyx.test');
        expect(message.Text).toContain(link);
      } finally {
        transport.onApplicationShutdown();
      }
    },
    TIMEOUT_MS,
  );

  it(
    'rejects when no SMTP server answers',
    async () => {
      // Port 9 (discard) on loopback: nothing listens there in the test setup.
      const transport = new SmtpEmailTransport(
        { smtpHost: '127.0.0.1', smtpPort: 9, from: 'no-reply@workaholyx.test' },
        TUNING_VALUES_V1.email,
      );
      try {
        await expect(
          transport.send({
            to: 'nobody@example.test',
            subject: 'never delivered',
            text: 'never delivered',
            messageId: `<send-email.${uuidv7()}@workaholyx.test>`,
          }),
        ).rejects.toMatchObject({ code: expect.any(String) });
      } finally {
        transport.onApplicationShutdown();
      }
    },
    TIMEOUT_MS,
  );
});
