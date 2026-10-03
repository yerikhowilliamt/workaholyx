// The client's network address (B1.10, System Design §7.1: "Configure only
// trusted proxy paths for client-IP forwarding"), and the trusted-peer rule
// the request ID (B0.10) uses too.
//
// Rule: the socket peer is the client, unless the peer is one of
// TRUSTED_PROXY_ADDRESSES. Only then is `X-Forwarded-For` read, from the right:
// trusted proxies are skipped and the first address that is not one is the
// client (entries to its left were written by the client and are ignored). A
// header from an untrusted peer is never read, so a direct client cannot pick
// its own address. A malformed entry stops the walk and the peer is used: one
// shared, stricter key rather than a value the client may have chosen.
import { isIP } from 'node:net';

const FORWARDED_FOR_HEADER = 'x-forwarded-for';

/** An IPv4 peer on a dual-stack socket appears as ::ffff:a.b.c.d; that is the IPv4 address. */
export function normalizeAddress(address: string): string {
  const trimmed = address.trim();
  if (trimmed.toLowerCase().startsWith('::ffff:') && isIP(trimmed.slice(7)) === 4) {
    return trimmed.slice(7);
  }
  return trimmed;
}

export function isTrustedPeer(address: string | undefined, trusted: readonly string[]): boolean {
  if (address === undefined) return false;
  return trusted.includes(normalizeAddress(address));
}

interface IncomingRequest {
  headers: Record<string, string | string[] | undefined>;
  socket: { remoteAddress?: string | undefined };
}

/** The client address of `request` under the rule above; `unknown` when the socket has none. */
export function clientAddress(request: IncomingRequest, trusted: readonly string[]): string {
  const peerAddress = request.socket.remoteAddress;
  if (peerAddress === undefined) return 'unknown';
  const peer = normalizeAddress(peerAddress);
  const header = request.headers[FORWARDED_FOR_HEADER];
  if (header === undefined || !trusted.includes(peer)) return peer;
  const entries = (Array.isArray(header) ? header.join(',') : header).split(',');
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = normalizeAddress(entries[index] ?? '');
    if (isIP(entry) === 0) return peer;
    if (!trusted.includes(entry)) return entry;
  }
  return peer;
}

/**
 * The key an address is counted under: an IPv4 address as it is, an IPv6
 * address by its /64 prefix, because one subscriber usually holds a whole /64
 * and could otherwise rotate addresses to evade a limit.
 */
export function addressKey(address: string): string {
  if (isIP(address) !== 6) return address;
  const hextets = expandIpv6(address);
  return `${hextets.slice(0, 4).join(':')}::/64`;
}

/** The eight hextets of an IPv6 address, lowercase and without leading zeros. */
function expandIpv6(address: string): string[] {
  const withoutZone = address.split('%')[0] ?? address;
  const [head = '', tail] = withoutZone.split('::');
  const toHextets = (part: string): string[] =>
    part === ''
      ? []
      : part.split(':').flatMap((group) => {
          if (isIP(group) !== 4) return [group];
          // An embedded IPv4 address is the last two hextets.
          const [a = 0, b = 0, c = 0, d = 0] = group.split('.').map(Number);
          return [((a << 8) | b).toString(16), ((c << 8) | d).toString(16)];
        });
  const left = toHextets(head);
  const right = tail === undefined ? [] : toHextets(tail);
  const zeros = Array.from({ length: 8 - left.length - right.length }, () => '0');
  return [...left, ...zeros, ...right].map((group) => parseInt(group, 16).toString(16));
}
