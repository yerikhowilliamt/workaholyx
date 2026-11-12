import { createTransport, type NodemailerError, type SMTPTransportOptions } from 'nodemailer';
import type { Environment } from '../../common/config/config.module';
import type { ConfiguredValues } from '../../common/config/configured-values';
import type { ApiLogger } from '../../common/logging/logger.module';
import { deriveEmailedToken } from '../../common/tokens/emailed-tokens';
import type { PrismaClient } from '../../generated/prisma/client';
import type { EmailedAuthTokenPurpose } from '../identity/auth-tokens';
import type { EnqueueJobInput } from './job-queue';
import { JOB_ERROR_CODE, type JobHandler, type JobResult } from './job-runner';

// The SEND_EMAIL job for auth tokens (System Design 4.7, D-21): the payload holds the token
// row's ID and nothing else. The worker reads the row, derives the token again with the row's
// key version and sends a plain-text email over SMTP. A job can run more than once (a worker
// that dies after the server accepted the message and before the result is recorded), so the
// same job always sends the same link with the same Message-ID; it never issues a token and
// never moves an expiry. No token, link or address reaches a log line or the job row: the
// handler catches every transport error and reports a fixed code.

/** How often a SEND_EMAIL job may run before it is DEAD. */
export const SEND_EMAIL_MAX_ATTEMPTS = 8;

/** The job that emails the token `authTokenId`; enqueue it in the transaction that issues it. */
export function authEmailJob(authTokenId: string): EnqueueJobInput {
  return {
    type: 'SEND_EMAIL',
    payload: { authTokenId },
    idempotencyKey: `send-email:${authTokenId}`,
    maxAttempts: SEND_EMAIL_MAX_ATTEMPTS,
  };
}

/** The handler's last_error codes. `retry` runs the job again; `dead` ends it at once. */
export const SEND_EMAIL_CODE = Object.freeze({
  /** dead: the payload is not exactly { authTokenId: <UUID> }. */
  PAYLOAD_INVALID: 'EMAIL_PAYLOAD_INVALID',
  /** dead: no such token row. */
  TOKEN_NOT_FOUND: 'EMAIL_TOKEN_NOT_FOUND',
  /** dead: the token's purpose is never emailed (GOOGLE_LINK). */
  PURPOSE_NOT_EMAILED: 'EMAIL_PURPOSE_NOT_EMAILED',
  /** dead: the row's key version is no longer in the key ring. */
  TOKEN_KEY_MISSING: 'EMAIL_TOKEN_KEY_MISSING',
  /** retry: refused connection, failed DNS lookup, broken socket. */
  CONNECTION_FAILED: 'EMAIL_CONNECTION_FAILED',
  /** retry: a timeout while connecting, waiting for the greeting or sending. */
  TIMEOUT: 'EMAIL_TIMEOUT',
  /** retry: the TLS handshake failed, or the server offers no STARTTLS where it is required. */
  TLS_FAILED: 'EMAIL_TLS_FAILED',
  /** retry: the login was refused (535) or is missing (530); the operator corrects the URL. */
  AUTH_FAILED: 'EMAIL_AUTH_FAILED',
  /** retry: a 4xx answer, or 503. */
  REJECTED_TEMPORARY: 'EMAIL_REJECTED_TEMPORARY',
  /** dead: the server refused the recipient for good (5xx to RCPT TO). */
  RECIPIENT_REJECTED: 'EMAIL_RECIPIENT_REJECTED',
  /** dead: the server refused the sender or the message for good (5xx to MAIL FROM or DATA). */
  REJECTED_PERMANENT: 'EMAIL_REJECTED_PERMANENT',
  /** retry: anything else. */
  SEND_FAILED: 'EMAIL_SEND_FAILED',
});

export interface SmtpTimeouts {
  /** Resolving the host, connecting and the greeting together. */
  readonly connectionMs: number;
  /** The wait for the server's greeting. */
  readonly greetingMs: number;
  /** A connection that stays silent this long is closed. */
  readonly socketMs: number;
  readonly dnsMs: number;
  /** One send from start to end. Below the runner's handler time limit. */
  readonly sendMs: number;
}

// Not System Design 6.2 values and not environment variables; only tests replace them.
export const SMTP_TIMEOUTS: SmtpTimeouts = Object.freeze({
  connectionMs: 10_000,
  greetingMs: 10_000,
  socketMs: 10_000,
  dnsMs: 5_000,
  sendMs: 30_000,
});

// Hosts on this machine: the only ones an smtp:// URL may reach without TLS (Mailpit).
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The transport options for an SMTP_URL. smtps:// is TLS from the start. smtp:// requires
 * STARTTLS unless the host is this machine, so a token or a password never crosses a network
 * in clear text; certificates are always verified. Only the scheme, host, port and credentials
 * are read: nodemailer would take any option from the URL's query string, TLS checks included.
 */
export function smtpOptions(
  smtpUrl: string,
  timeouts: SmtpTimeouts = SMTP_TIMEOUTS,
): SMTPTransportOptions {
  const url = new URL(smtpUrl);
  const secure = url.protocol === 'smtps:';
  const hasCredentials = url.username !== '' || url.password !== '';
  return {
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: url.port === '' ? undefined : Number(url.port),
    secure,
    requireTLS: !secure && !LOOPBACK_HOSTS.has(url.hostname.toLowerCase()),
    auth: hasCredentials
      ? { user: decodeURIComponent(url.username), pass: decodeURIComponent(url.password) }
      : undefined,
    connectionTimeout: timeouts.connectionMs,
    greetingTimeout: timeouts.greetingMs,
    socketTimeout: timeouts.socketMs,
    dnsTimeout: timeouts.dnsMs,
    // A message is fixed text; nothing in it may ever name a file or a URL to load.
    disableFileAccess: true,
    disableUrlAccess: true,
  };
}

/** `86400` is "24 hours", `3600` is "1 hour", `600` is "10 minutes". */
function lifetimeText(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  const [count, unit] = minutes % 60 === 0 ? [minutes / 60, 'hour'] : [minutes, 'minute'];
  return `${String(count)} ${unit}${count === 1 ? '' : 's'}`;
}

interface EmailText {
  readonly subject: string;
  /** The web app's page for the link; the token travels in the fragment. */
  readonly path: string;
  readonly lifetimeSeconds: (tokens: ConfiguredValues['tokens']) => number;
  readonly body: (link: string, lifetime: string) => string;
}

// Plain text, English, no user-supplied text: a registration may name an address its owner
// does not control, so nothing the registrant typed is sent to it.
const EMAILS: Readonly<Record<EmailedAuthTokenPurpose, EmailText>> = {
  EMAIL_VERIFICATION: {
    subject: 'Verify your email address for Workaholyx',
    path: '/verify-email',
    lifetimeSeconds: (tokens) => tokens.emailVerificationSeconds,
    body: (link, lifetime) =>
      [
        'Welcome to Workaholyx.',
        'Open this link to verify your email address:',
        link,
        `The link works once and expires ${lifetime} after it was requested.`,
        'If you did not create a Workaholyx account, you can ignore this email.',
      ].join('\n\n') + '\n',
  },
  PASSWORD_RESET: {
    subject: 'Reset your Workaholyx password',
    path: '/reset-password',
    lifetimeSeconds: (tokens) => tokens.passwordResetSeconds,
    body: (link, lifetime) =>
      [
        'We received a request to reset the password of your Workaholyx account.',
        'Open this link to choose a new password:',
        link,
        `The link works once and expires ${lifetime} after it was requested.`,
        'If you did not ask for this, you can ignore this email. Your password stays the same.',
      ].join('\n\n') + '\n',
  },
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The token row ID of a payload that is exactly { authTokenId: <UUID> }. */
function authTokenIdOf(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined;
  const id = (payload as { authTokenId?: unknown }).authTokenId;
  return Object.keys(payload).length === 1 && typeof id === 'string' && UUID.test(id)
    ? id
    : undefined;
}

type Failure = Exclude<JobResult, { outcome: 'succeeded' }>;

const retry = (code: string): Failure => ({ outcome: 'retry', code });
const dead = (code: string): Failure => ({ outcome: 'dead', code });

// The commands that carry the message: only a 5xx answer to one of these refuses this message.
const MESSAGE_COMMANDS = new Set(['MAIL FROM', 'RCPT TO', 'DATA']);

/** The fixed code for a failed send. The error's text can hold the recipient: never read. */
function failureOf({ code, responseCode, command }: NodemailerError): Failure {
  // Before the answer codes: a refused login is a 5xx answer, and it is not about the message.
  // 530 asks for a login the URL does not carry, whichever command it answers.
  if (code === 'EAUTH' || code === 'ENOAUTH' || code === 'EOAUTH2' || responseCode === 530) {
    return retry(SEND_EMAIL_CODE.AUTH_FAILED);
  }
  if (code === 'ETLS' || code === 'EREQUIRETLS') return retry(SEND_EMAIL_CODE.TLS_FAILED);
  // EABORT is the limit for one whole send.
  if (code === 'ETIMEDOUT' || code === 'EABORT') return retry(SEND_EMAIL_CODE.TIMEOUT);
  if (typeof responseCode === 'number') {
    // RFC 5321: 5yz is permanent, except 503 (bad sequence), which is about the session.
    const permanent = responseCode >= 500 && responseCode < 600 && responseCode !== 503;
    if (!permanent) return retry(SEND_EMAIL_CODE.REJECTED_TEMPORARY);
    if (command === 'RCPT TO') return dead(SEND_EMAIL_CODE.RECIPIENT_REJECTED);
    if (command !== undefined && MESSAGE_COMMANDS.has(command)) {
      return dead(SEND_EMAIL_CODE.REJECTED_PERMANENT);
    }
    // A 5xx greeting or EHLO answer refuses this client, not this message.
    return retry(SEND_EMAIL_CODE.SEND_FAILED);
  }
  if (code === 'ECONNECTION' || code === 'ESOCKET' || code === 'EDNS') {
    return retry(SEND_EMAIL_CODE.CONNECTION_FAILED);
  }
  return retry(SEND_EMAIL_CODE.SEND_FAILED);
}

/** The parts of AppConfig the handler reads, with the email settings present. */
export interface SendEmailConfig {
  readonly env: Pick<Environment, 'publicOrigin' | 'emailedTokenKeys'> & {
    readonly email: NonNullable<Environment['email']>;
  };
  readonly values: Pick<ConfiguredValues, 'tokens'>;
}

export interface SendEmailDependencies {
  readonly prisma: PrismaClient;
  readonly config: SendEmailConfig;
  readonly logger: ApiLogger;
  /** Tests only. */
  readonly timeouts?: SmtpTimeouts;
}

interface TokenRow {
  readonly purpose: string;
  readonly keyVersion: number;
  readonly consumed: boolean;
  readonly expired: boolean;
  readonly email: string;
}

/**
 * The SEND_EMAIL handler. One transport for the process, without a pool: every send opens its
 * own connection and closes it, so nothing is left to close on shutdown.
 */
export function createSendEmailHandler(dependencies: SendEmailDependencies): JobHandler {
  const { prisma, config, logger } = dependencies;
  const timeouts = dependencies.timeouts ?? SMTP_TIMEOUTS;
  const { smtpUrl, from } = config.env.email;
  const transport = createTransport(smtpOptions(smtpUrl, timeouts));
  // The sender's domain: the same on every worker, so a job keeps one Message-ID.
  const messageIdDomain = from.slice(from.lastIndexOf('@') + 1);

  return async (job) => {
    const authTokenId = authTokenIdOf(job.payload);
    if (authTokenId === undefined) return dead(SEND_EMAIL_CODE.PAYLOAD_INVALID);

    // Validity in database time (ADR-0001), the same comparison as consumeAuthToken. The
    // foreign key keeps the user, so a missing row is a missing token.
    const [row] = await prisma.$queryRaw<TokenRow[]>`
      SELECT t.purpose::text AS purpose, t.token_key_version AS "keyVersion",
             t.consumed_at IS NOT NULL AS consumed, t.expires_at <= now() AS expired,
             u.email::text AS email
        FROM auth_tokens t JOIN users u ON u.id = t.user_id
       WHERE t.id = ${authTokenId}::uuid`;
    if (row === undefined) return dead(SEND_EMAIL_CODE.TOKEN_NOT_FOUND);
    if (!Object.hasOwn(EMAILS, row.purpose)) return dead(SEND_EMAIL_CODE.PURPOSE_NOT_EMAILED);
    const purpose = row.purpose as EmailedAuthTokenPurpose;
    const email = EMAILS[purpose];

    const ids = { jobId: job.id, authTokenId };
    if (row.consumed || row.expired) {
      logger.write(
        'info',
        {
          event: 'email.skipped',
          ...ids,
          reason: row.consumed ? 'TOKEN_CONSUMED' : 'TOKEN_EXPIRED',
        },
        'Email not sent: its token is no longer valid',
      );
      return { outcome: 'succeeded' };
    }

    const ring = config.env.emailedTokenKeys;
    if (!ring.keys.some((key) => key.version === row.keyVersion)) {
      return dead(SEND_EMAIL_CODE.TOKEN_KEY_MISSING);
    }
    const token = deriveEmailedToken(ring, row.keyVersion, purpose, authTokenId);
    const link = `${config.env.publicOrigin}${email.path}#token=${token}`;

    try {
      await transport.sendMail({
        // Address objects: a string would be parsed as a list of addresses.
        from: { name: '', address: from },
        to: { name: '', address: row.email },
        subject: email.subject,
        text: email.body(link, lifetimeText(email.lifetimeSeconds(config.values.tokens))),
        messageId: `<send-email.${job.id}@${messageIdDomain}>`,
        signal: AbortSignal.timeout(timeouts.sendMs),
      });
    } catch (error: unknown) {
      const details = (typeof error === 'object' && error !== null ? error : {}) as NodemailerError;
      const failure = failureOf(details);
      const { code, responseCode } = details;
      logger.write(
        'warn',
        {
          event: 'email.send_failed',
          ...ids,
          code: failure.code,
          // nodemailer's own code and the SMTP answer code; never the answer's text.
          smtpCode: typeof code === 'string' && JOB_ERROR_CODE.test(code) ? code : undefined,
          responseCode: Number.isInteger(responseCode) ? responseCode : undefined,
        },
        'Sending an email failed',
      );
      return failure;
    }
    return { outcome: 'succeeded' };
  };
}
