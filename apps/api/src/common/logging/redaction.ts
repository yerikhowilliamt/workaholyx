export const REDACTED = '[REDACTED]';

// Match these names at every depth, including array members. Header casing and
// snake/kebab-case spellings are normalized; values never define the policy.
export const REDACTED_FIELDS = [
  'password',
  'passwordHash',
  'currentPassword',
  'oldPassword',
  'newPassword',
  'credentials',
  'secret',
  'clientSecret',
  'apiKey',
  'token',
  'tokens',
  'accessToken',
  'refreshToken',
  'idToken',
  'csrfToken',
  'sessionToken',
  'invitationToken',
  'verificationToken',
  'resetToken',
  'recoveryToken',
  'cookie',
  'cookies',
  'setCookie',
  'authorization',
  'proxyAuthorization',
  'headers',
  'commentBody',
  'commentText',
  'cardTitle',
  'cardDescription',
  'fileContent',
  'fileContents',
  'rawFileContents',
  'body',
  'title',
  'description',
  'content',
  'contents',
  'url',
  'originalUrl',
  'rawUrl',
  'path',
  'query',
  'queryString',
  'search',
  'params',
  'message',
  'stack',
  'cause',
] as const;

function normalize(name: string): string {
  return name.replace(/[_-]/g, '').toLowerCase();
}

const sensitiveNames = new Set(REDACTED_FIELDS.map(normalize));

function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item: unknown) => scrub(item));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, nested]: [string, unknown]) => [
      key,
      sensitiveNames.has(normalize(key)) ? REDACTED : scrub(nested),
    ]),
  );
}

/**
 * Scrub the final serialized record, including child bindings and serializer/toJSON
 * output. A failure omits the entire original record. This cannot scrub a secret
 * embedded in `msg` or stored under an unknown field name: messages must be fixed
 * operational text, never interpolated user input, URLs, error text or content.
 */
export function redactLogLine(line: string): string {
  try {
    const entry: unknown = JSON.parse(line);
    return `${JSON.stringify(scrub(entry))}\n`;
  } catch {
    return '{"level":50,"event":"logging.redaction_failed","msg":"Log entry omitted"}\n';
  }
}
