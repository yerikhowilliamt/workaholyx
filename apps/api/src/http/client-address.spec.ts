import { describe, expect, it } from '@jest/globals';

import { addressKey, clientAddress, isTrustedPeer, normalizeAddress } from './client-address.js';

function request(peer: string | undefined, forwardedFor?: string | string[]) {
  return {
    headers: forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor },
    socket: { remoteAddress: peer },
  };
}

const PROXY = '10.0.0.2';
const SECOND_PROXY = '10.0.0.3';

describe('clientAddress (B1.10)', () => {
  it('is the peer when the peer is not a trusted proxy, whatever X-Forwarded-For says', () => {
    expect(clientAddress(request('198.51.100.7', '203.0.113.9'), [PROXY])).toBe('198.51.100.7');
    expect(clientAddress(request('198.51.100.7', '203.0.113.9'), [])).toBe('198.51.100.7');
  });

  it('is the address the trusted proxy appended, not one the client wrote before it', () => {
    expect(clientAddress(request(PROXY, '203.0.113.9'), [PROXY])).toBe('203.0.113.9');
    expect(clientAddress(request(PROXY, '1.2.3.4, 203.0.113.9'), [PROXY])).toBe('203.0.113.9');
  });

  it('skips a chain of trusted proxies from the right', () => {
    expect(
      clientAddress(request(PROXY, `1.2.3.4, 203.0.113.9, ${SECOND_PROXY}`), [PROXY, SECOND_PROXY]),
    ).toBe('203.0.113.9');
    expect(
      clientAddress(request(PROXY, ['1.2.3.4', `203.0.113.9, ${SECOND_PROXY}`]), [
        PROXY,
        SECOND_PROXY,
      ]),
    ).toBe('203.0.113.9');
  });

  it('falls back to the peer when the header is absent, malformed or names only proxies', () => {
    expect(clientAddress(request(PROXY), [PROXY])).toBe(PROXY);
    expect(clientAddress(request(PROXY, '203.0.113.9, not-an-ip'), [PROXY])).toBe(PROXY);
    expect(clientAddress(request(PROXY, ''), [PROXY])).toBe(PROXY);
    expect(clientAddress(request(PROXY, SECOND_PROXY), [PROXY, SECOND_PROXY])).toBe(PROXY);
  });

  it('reads an IPv4 peer on a dual-stack socket as IPv4', () => {
    expect(clientAddress(request(`::ffff:${PROXY}`, '203.0.113.9'), [PROXY])).toBe('203.0.113.9');
    expect(clientAddress(request('::ffff:198.51.100.7'), [])).toBe('198.51.100.7');
    expect(normalizeAddress('::FFFF:198.51.100.7')).toBe('198.51.100.7');
    expect(isTrustedPeer(`::ffff:${PROXY}`, [PROXY])).toBe(true);
    expect(isTrustedPeer(undefined, [PROXY])).toBe(false);
  });

  it('is "unknown" when the socket has no address', () => {
    expect(clientAddress(request(undefined, '203.0.113.9'), [PROXY])).toBe('unknown');
  });
});

describe('addressKey (B1.10)', () => {
  it('keeps an IPv4 address as it is', () => {
    expect(addressKey('203.0.113.9')).toBe('203.0.113.9');
  });

  it('counts IPv6 addresses by their /64 prefix', () => {
    const key = addressKey('2001:db8:1:2:aaaa::1');
    expect(key).toBe('2001:db8:1:2::/64');
    expect(addressKey('2001:0DB8:0001:0002:bbbb:cccc:dddd:eeee')).toBe(key);
    expect(addressKey('2001:db8:1:3::1')).not.toBe(key);
    expect(addressKey('::1')).toBe('0:0:0:0::/64');
    expect(addressKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(addressKey('64:ff9b:1:2::192.0.2.1')).toBe('64:ff9b:1:2::/64');
  });

  it('passes a non-address through unchanged', () => {
    expect(addressKey('unknown')).toBe('unknown');
  });
});
