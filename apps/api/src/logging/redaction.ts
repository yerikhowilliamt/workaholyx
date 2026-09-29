// Redaction applied to every log entry (System Design §7.4): logs carry IDs,
// outcome codes and timing, never credentials, tokens, file contents, comment
// bodies or card contents, so they cannot become a second content archive.
//
// Matching is by key name at any depth. A key is normalized (lower case, only
// letters and digits), so `Set-Cookie`, `set_cookie` and `setCookie` match the
// same entry. Free text (a message string, an error message) is not scanned:
// never interpolate a redacted value into a message.

export const REDACTED = '[Redacted]';
export const REDACTED_BINARY = '[Redacted binary]';

/** A key containing one of these is always redacted (`passwordHash`, `x-csrf-token`, `clientSecret`). */
const REDACTED_KEY_PARTS: readonly string[] = [
  'password',
  'passwd',
  'token',
  'secret',
  'cookie',
  'authorization',
  'apikey',
  'credential',
];

/**
 * A key ending with one of these is redacted (`title`, `cardTitle`, `commentBody`,
 * `fileContents`, and `reason`, the ERD column of card changes and disputes).
 */
const REDACTED_KEY_SUFFIXES: readonly string[] = [
  'title',
  'description',
  'body',
  'content',
  'contents',
  'reason',
];

/**
 * Other card and dispute text (ERD column names), file data, and Node's flat
 * header list (`['Authorization', 'Bearer …']`), whose values carry no key.
 */
const REDACTED_KEYS: ReadonlySet<string> = new Set([
  'comment',
  'worksummary',
  'expectedoutcome',
  'file',
  'filedata',
  'rawheaders',
]);

const MAX_DEPTH = 10;

export function isRedactedKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return (
    REDACTED_KEYS.has(normalized) ||
    REDACTED_KEY_PARTS.some((part) => normalized.includes(part)) ||
    REDACTED_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
  );
}

/**
 * Returns a copy of `value` with every redacted key's value replaced and every
 * binary value (file contents) removed. `skipKeys` names top-level keys whose
 * value a pino serializer replaces later (the serializer redacts its own
 * output), so a raw request or response object is not walked here.
 */
export function redactLogValue(value: unknown, skipKeys: ReadonlySet<string> = new Set()): unknown {
  return redact(value, 0, new WeakSet(), skipKeys);
}

function redact(
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
  skipKeys: ReadonlySet<string>,
): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return REDACTED_BINARY;
  if (seen.has(value)) return '[Circular]';
  if (depth >= MAX_DEPTH) return '[Truncated]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item: unknown) => redact(item, depth + 1, seen, new Set()));
    }
    if (isSerializedBinary(value)) return REDACTED_BINARY;
    // A value that serializes itself (Date, for example) carries no keys.
    if (!(value instanceof Error) && typeof (value as { toJSON?: unknown }).toJSON === 'function') {
      return value;
    }
    const copy: Record<string, unknown> = {};
    if (value instanceof Error) {
      // Error fields are not enumerable, so JSON would drop them.
      copy.type = value.name;
      copy.message = value.message;
      copy.stack = value.stack;
    }
    for (const [key, child] of Object.entries(value)) {
      if (skipKeys.has(key)) copy[key] = child;
      else if (isRedactedKey(key)) copy[key] = REDACTED;
      else copy[key] = redact(child, depth + 1, seen, new Set());
    }
    return copy;
  } finally {
    seen.delete(value);
  }
}

/**
 * Binary data already turned into JSON, as the destination pass sees it: pino
 * serializes child bindings and serializer output (error properties) before any
 * formatter can see the `Buffer` itself. `Buffer#toJSON` gives
 * `{ type: 'Buffer', data: [...] }`; a typed array gives `{ "0": n, "1": n, ... }`.
 */
function isSerializedBinary(value: object): boolean {
  const entries = Object.entries(value);
  if (entries.length === 0) return false;
  const { type, data } = value as { type?: unknown; data?: unknown };
  if (entries.length === 2 && type === 'Buffer' && Array.isArray(data)) return true;
  return entries.every(([key, item], index) => key === String(index) && typeof item === 'number');
}
