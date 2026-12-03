import { createTransport, type NodemailerError, type SMTPTransportOptions } from 'nodemailer';
import type { Environment } from '../../common/config/config.module';
import type { ConfiguredValues } from '../../common/config/configured-values';
import type { ApiLogger } from '../../common/logging/logger.module';
import { deriveEmailedToken } from '../../common/tokens/emailed-tokens';
import type { PrismaClient } from '../../generated/prisma/client';
import type { EmailedAuthTokenPurpose } from '../identity/auth-tokens';
import { JOB_ERROR_CODE, type JobHandler, type JobResult } from './job-runner';

// The SEND_EMAIL job for auth tokens and invitations (System Design 4.7, D-21): the payload holds
// the token row's or the invitation's ID and nothing else. The worker reads the row, derives the
// token again with the row's key version and sends a plain-text email over SMTP. A job can run more than once (a worker
// that dies after the server accepted the message and before the result is recorded), so the
// same job always sends the same link with the same Message-ID; it never issues a token and
// never moves an expiry. No token, link or address reaches a log line or the job row: the
// handler catches every transport error and reports a fixed code.

/** The handler's last_error codes. `retry` runs the job again; `dead` ends it at once. */
export const SEND_EMAIL_CODE = Object.freeze({
  /** dead: the payload is not exactly { authTokenId: <UUID> } or exactly { invitationId: <UUID> }. */
  PAYLOAD_INVALID: 'EMAIL_PAYLOAD_INVALID',
  /** dead: no such token row or invitation (an invitation row holds its own token). */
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

/** `604800` is "7 days". */
function daysText(seconds: number): string {
  const days = Math.round(seconds / 86_400);
  return `${String(days)} day${days === 1 ? '' : 's'}`;
}

// The organization's and the workspace's names are text an administrator typed, sent to an
// address that administrator chose. Every run of whitespace or control characters (U+0085
// included) becomes one space, so a name stays on the line where the template puts it and cannot
// add a line, such as a second link, to the body. A link written inside a name is still sent as
// text: an accepted risk, as the inviter is an active owner, is rate-limited and chooses the
// address anyway. The subjects carry no typed text.
const INVITATION_SUBJECT = 'You are invited to join an organization on Workaholyx';
const WORKSPACE_INVITATION_SUBJECT = 'You are invited to join a workspace on Workaholyx';
const INVITATION_PATH = '/accept-invitation';

const oneLine = (name: string): string => name.replace(/[\s\p{Cc}]+/gu, ' ');

function invitationBody(
  organizationName: string,
  workspaceName: string | null,
  role: string,
  link: string,
  lifetime: string,
) {
  const scope =
    workspaceName === null
      ? `the organization "${oneLine(organizationName)}"`
      : `the workspace "${oneLine(workspaceName)}" of the organization "${oneLine(organizationName)}"`;
  return (
    [
      `You are invited to join ${scope} on Workaholyx as ${role === 'OWNER' ? 'an owner' : 'a member'}.`,
      'Open this link to accept the invitation:',
      link,
      `Sign in or create an account with this email address to accept it. The invitation expires ${lifetime} after it was sent.`,
      'If you did not expect this invitation, you can ignore this email.',
    ].join('\n\n') + '\n'
  );
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Target = { readonly authTokenId: string } | { readonly invitationId: string };

/** The row a payload names when it is exactly { authTokenId: <UUID> } or { invitationId: <UUID> }. */
function targetOf(payload: unknown): Target | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined;
  const entries = Object.entries(payload);
  if (entries.length !== 1) return undefined;
  const [key, id] = entries[0] ?? [];
  if (typeof id !== 'string' || !UUID.test(id)) return undefined;
  if (key === 'authTokenId') return { authTokenId: id };
  if (key === 'invitationId') return { invitationId: id };
  return undefined;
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

interface InvitationRow {
  readonly status: string;
  readonly expired: boolean;
  readonly keyVersion: number;
  readonly email: string;
  readonly role: string;
  readonly organizationName: string;
  readonly workspaceName: string | null;
}

/** What to send, or why nothing is sent (`skip`, the job succeeds), or the failure. */
type Message =
  | { readonly to: string; readonly subject: string; readonly text: string }
  | { readonly skip: string }
  | Failure;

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

  const ring = config.env.emailedTokenKeys;
  const hasKey = (version: number): boolean => ring.keys.some((key) => key.version === version);

  async function authTokenMessage(authTokenId: string): Promise<Message> {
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
    if (row.consumed) return { skip: 'TOKEN_CONSUMED' };
    if (row.expired) return { skip: 'TOKEN_EXPIRED' };
    if (!hasKey(row.keyVersion)) return dead(SEND_EMAIL_CODE.TOKEN_KEY_MISSING);
    const purpose = row.purpose as EmailedAuthTokenPurpose;
    const email = EMAILS[purpose];
    const token = deriveEmailedToken(ring, row.keyVersion, purpose, authTokenId);
    const link = `${config.env.publicOrigin}${email.path}#token=${token}`;
    return {
      to: row.email,
      subject: email.subject,
      text: email.body(link, lifetimeText(email.lifetimeSeconds(config.values.tokens))),
    };
  }

  // The same order as for a token: validity before the key version, so an invitation that can no
  // longer be accepted is skipped even when its key left the ring.
  async function invitationMessage(invitationId: string): Promise<Message> {
    const [row] = await prisma.$queryRaw<InvitationRow[]>`
      SELECT i.status::text AS status, i.expires_at <= now() AS expired,
             i.token_key_version AS "keyVersion", i.email::text AS email, i.role::text AS role,
             o.name AS "organizationName", w.name AS "workspaceName"
        FROM invitations i JOIN organizations o ON o.id = i.organization_id
        LEFT JOIN workspaces w ON w.id = i.workspace_id
       WHERE i.id = ${invitationId}::uuid`;
    if (row === undefined) return dead(SEND_EMAIL_CODE.TOKEN_NOT_FOUND);
    if (row.status !== 'PENDING') return { skip: 'INVITATION_NOT_PENDING' };
    if (row.expired) return { skip: 'INVITATION_EXPIRED' };
    if (!hasKey(row.keyVersion)) return dead(SEND_EMAIL_CODE.TOKEN_KEY_MISSING);
    const token = deriveEmailedToken(ring, row.keyVersion, 'INVITATION', invitationId);
    const link = `${config.env.publicOrigin}${INVITATION_PATH}#token=${token}`;
    const lifetime = daysText(config.values.tokens.invitationSeconds);
    return {
      to: row.email,
      subject: row.workspaceName === null ? INVITATION_SUBJECT : WORKSPACE_INVITATION_SUBJECT,
      text: invitationBody(row.organizationName, row.workspaceName, row.role, link, lifetime),
    };
  }

  return async (job) => {
    const target = targetOf(job.payload);
    if (target === undefined) return dead(SEND_EMAIL_CODE.PAYLOAD_INVALID);
    const message =
      'authTokenId' in target
        ? await authTokenMessage(target.authTokenId)
        : await invitationMessage(target.invitationId);
    if ('outcome' in message) return message;

    const ids = { jobId: job.id, ...target };
    if ('skip' in message) {
      logger.write(
        'info',
        { event: 'email.skipped', ...ids, reason: message.skip },
        'Email not sent: its token is no longer valid',
      );
      return { outcome: 'succeeded' };
    }

    try {
      await transport.sendMail({
        // Address objects: a string would be parsed as a list of addresses.
        from: { name: '', address: from },
        to: { name: '', address: message.to },
        subject: message.subject,
        text: message.text,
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
