// The plain-text email for an emailed auth token (B1.4). The link paths are
// proposals until the frontend integration contract is frozen at the Backend
// Gate (B1 micro-tasks §1). The token is in the URL fragment, which browsers
// never send to a server, so it stays out of server and proxy logs and
// Referer headers; the web page reads it and posts it to the API.
import type { EnqueueJobInput } from '../jobs/enqueue-job.js';
import type { SendEmailPayload } from '../jobs/job-payloads.js';
import type { EmailMessage } from './email-transport.js';

/** The purposes that are emailed. A GOOGLE_LINK token is derived the same way but never emailed. */
export type EmailedTokenPurpose = 'EMAIL_VERIFICATION' | 'PASSWORD_RESET';

const CONTENT: Readonly<
  Record<EmailedTokenPurpose, { path: string; subject: string; action: string }>
> = {
  EMAIL_VERIFICATION: {
    path: '/verify-email',
    subject: 'Verify your Workaholyx email address',
    action: 'confirm your email address',
  },
  PASSWORD_RESET: {
    path: '/reset-password',
    subject: 'Reset your Workaholyx password',
    action: 'choose a new password',
  },
};

export function isEmailedTokenPurpose(purpose: string): purpose is EmailedTokenPurpose {
  return Object.hasOwn(CONTENT, purpose);
}

/** The link an email carries: `<APP_BASE_URL><path>#token=<token>`. */
export function authTokenLink(
  appBaseUrl: string,
  purpose: EmailedTokenPurpose,
  token: string,
): string {
  return `${appBaseUrl}${CONTENT[purpose].path}#token=${token}`;
}

export interface AuthTokenEmailInput {
  readonly jobId: string;
  readonly to: string;
  readonly purpose: EmailedTokenPurpose;
  readonly link: string;
  /** How long the link works, for example "24 hours" (System Design §6.2). */
  readonly validFor: string;
  /** The sender address; its domain names the Message-ID. */
  readonly from: string;
}

export function authTokenEmail(input: AuthTokenEmailInput): EmailMessage {
  const content = CONTENT[input.purpose];
  const domain = input.from.slice(input.from.lastIndexOf('@') + 1);
  return {
    to: input.to,
    subject: content.subject,
    text: [
      `Use this link to ${content.action}:`,
      '',
      input.link,
      '',
      `The link works once and expires after ${input.validFor}.`,
      'If you did not ask for this, you can ignore this email.',
      '',
    ].join('\n'),
    messageId: `<send-email.${input.jobId}@${domain}>`,
  };
}

/** The SEND_EMAIL job for one token row: the payload is the row ID only. */
export function authTokenEmailJob(tokenId: string): EnqueueJobInput {
  const payload: SendEmailPayload = { kind: 'AUTH_TOKEN', tokenId };
  return { type: 'SEND_EMAIL', payload, idempotencyKey: `SEND_EMAIL:AUTH_TOKEN:${tokenId}` };
}

/** "24 hours", "1 hour", "10 minutes". */
export function describeDuration(ms: number): string {
  const hours = ms / 3_600_000;
  if (Number.isInteger(hours)) return `${String(hours)} hour${hours === 1 ? '' : 's'}`;
  const minutes = Math.round(ms / 60_000);
  return `${String(minutes)} minute${minutes === 1 ? '' : 's'}`;
}
