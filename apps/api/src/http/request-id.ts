import { isIP } from 'node:net';

import { uuidv7 } from '../database/uuidv7.js';

/** Header a trusted reverse proxy sets, and the response echoes. */
export const REQUEST_ID_HEADER = 'x-request-id';

/** Accepted form of a proxy-supplied ID; anything else is replaced by a new one. */
const TRUSTED_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

const requestIds = new WeakMap<object, string>();

interface IncomingRequest {
  headers: Record<string, string | string[] | undefined>;
  socket: { remoteAddress?: string | undefined };
}

/**
 * Sets the ID of an HTTP request once, when it arrives (System Design §7.4).
 * The `x-request-id` header is used only when the connection comes from one of
 * `trustedProxyAddresses` and the value has the accepted form; otherwise the
 * server creates a UUIDv7.
 */
export function assignRequestId(
  request: IncomingRequest,
  trustedProxyAddresses: readonly string[],
): string {
  const header = request.headers[REQUEST_ID_HEADER];
  const id =
    typeof header === 'string' &&
    TRUSTED_ID_PATTERN.test(header) &&
    isTrustedPeer(request.socket.remoteAddress, trustedProxyAddresses)
      ? header
      : uuidv7();
  requestIds.set(request, id);
  return id;
}

/**
 * The ID of an HTTP request: the one assigned on arrival, or, when the request
 * never passed the request context middleware, one created on first use and
 * stable for the request's lifetime.
 */
export function requestIdOf(request: object): string {
  let id = requestIds.get(request);
  if (id === undefined) {
    id = uuidv7();
    requestIds.set(request, id);
  }
  return id;
}

function isTrustedPeer(address: string | undefined, trusted: readonly string[]): boolean {
  if (address === undefined) return false;
  // An IPv4 peer on a dual-stack socket appears as ::ffff:a.b.c.d.
  const peer =
    address.startsWith('::ffff:') && isIP(address.slice(7)) === 4 ? address.slice(7) : address;
  return trusted.includes(peer);
}
