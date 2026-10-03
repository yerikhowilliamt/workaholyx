// The origin allow-list check (B1.9, System Design §8.1: "restrict accepted
// origins, including Socket.IO handshakes"). A plain function over request
// headers, so the HTTP guard uses it now and the Socket.IO handshake reuses it
// in B3 without Nest.
//
// Rule: the `Origin` header decides when it is present; only when it is absent
// does the origin of the `Referer` header decide. The value must equal one of
// the allowed origins exactly, in the serialized form browsers send
// (`scheme://host[:port]`, lowercase, default port omitted). `Origin: null`
// (sandboxed frames, some redirects, `file:`), an empty value, a repeated
// header and a malformed Referer are never allowed; a request with neither
// header is refused as missing.

/** The request headers the check reads (Node's `IncomingHttpHeaders` satisfies this). */
export interface OriginHeaders {
  readonly origin?: string | string[] | undefined;
  readonly referer?: string | string[] | undefined;
}

export type OriginCheckResult = 'allowed' | 'missing' | 'not_allowed';

export function checkRequestOrigin(
  headers: OriginHeaders,
  allowedOrigins: readonly string[],
): OriginCheckResult {
  const { origin, referer } = headers;
  if (origin !== undefined) {
    // A repeated header (an array, or Node's ", "-joined form) is ambiguous: never allowed.
    if (typeof origin !== 'string') return 'not_allowed';
    return allowedOrigins.includes(origin) ? 'allowed' : 'not_allowed';
  }
  if (referer === undefined || referer === '') return 'missing';
  if (typeof referer !== 'string') return 'not_allowed';
  const refererOrigin = originOf(referer);
  return refererOrigin !== undefined && allowedOrigins.includes(refererOrigin)
    ? 'allowed'
    : 'not_allowed';
}

/** The origin of an absolute http(s) URL; `undefined` for anything else. */
function originOf(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}
