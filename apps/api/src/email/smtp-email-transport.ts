import { type OnApplicationShutdown } from '@nestjs/common';
import { createTransport } from 'nodemailer';

import type { TuningValues } from '../config/tuning-values.js';
import type { MailEnvironment } from '../config/environment.js';
import type { EmailMessage, EmailTransport } from './email-transport.js';

/**
 * SMTP adapter (nodemailer). No authentication and no required TLS: that fits
 * Mailpit; the production provider and its transport security are chosen in
 * FV. nodemailer upgrades to STARTTLS when the server offers it. The timeouts
 * are far below the job lease, so a hung server cannot outlive it.
 */
export class SmtpEmailTransport implements EmailTransport, OnApplicationShutdown {
  private readonly transporter;

  constructor(
    private readonly mail: MailEnvironment,
    timeouts: TuningValues['email'],
  ) {
    this.transporter = createTransport({
      host: mail.smtpHost,
      port: mail.smtpPort,
      secure: false,
      connectionTimeout: timeouts.connectionTimeoutMs,
      greetingTimeout: timeouts.greetingTimeoutMs,
      socketTimeout: timeouts.socketTimeoutMs,
    });
  }

  async send(message: EmailMessage): Promise<void> {
    await this.transporter.sendMail({
      from: this.mail.from,
      to: message.to,
      subject: message.subject,
      text: message.text,
      messageId: message.messageId,
    });
  }

  onApplicationShutdown(): void {
    this.transporter.close();
  }
}
