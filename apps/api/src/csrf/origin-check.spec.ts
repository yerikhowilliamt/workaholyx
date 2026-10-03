import { describe, expect, it } from '@jest/globals';

import { checkRequestOrigin } from './origin-check.js';

const ALLOWED = ['https://app.workaholyx.test', 'http://localhost:3001'];

describe('checkRequestOrigin (B1.9)', () => {
  it('allows an Origin equal to an allowed origin', () => {
    expect(checkRequestOrigin({ origin: 'https://app.workaholyx.test' }, ALLOWED)).toBe('allowed');
    expect(checkRequestOrigin({ origin: 'http://localhost:3001' }, ALLOWED)).toBe('allowed');
  });

  it.each([
    ['another host', 'https://evil.example.test'],
    ['a sibling subdomain', 'https://x.app.workaholyx.test'],
    ['a suffix trick', 'https://app.workaholyx.test.evil.example.test'],
    ['another scheme', 'http://app.workaholyx.test'],
    ['another port', 'http://localhost:3002'],
    ['a trailing slash', 'https://app.workaholyx.test/'],
    ['a different case', 'https://APP.workaholyx.test'],
    ['the null origin', 'null'],
    ['an empty value', ''],
    ['two joined values', 'https://app.workaholyx.test, https://evil.example.test'],
  ])('refuses an Origin with %s', (_name, origin) => {
    expect(checkRequestOrigin({ origin }, ALLOWED)).toBe('not_allowed');
  });

  it('refuses a repeated Origin header', () => {
    expect(
      checkRequestOrigin(
        { origin: ['https://app.workaholyx.test', 'https://app.workaholyx.test'] },
        ALLOWED,
      ),
    ).toBe('not_allowed');
  });

  it('lets Origin decide even when Referer names an allowed page', () => {
    expect(
      checkRequestOrigin(
        { origin: 'null', referer: 'https://app.workaholyx.test/boards' },
        ALLOWED,
      ),
    ).toBe('not_allowed');
    expect(
      checkRequestOrigin(
        { origin: 'https://app.workaholyx.test', referer: 'https://evil.example.test/' },
        ALLOWED,
      ),
    ).toBe('allowed');
  });

  it('falls back to the origin of Referer when there is no Origin', () => {
    expect(
      checkRequestOrigin({ referer: 'https://app.workaholyx.test/boards?x=1#y' }, ALLOWED),
    ).toBe('allowed');
    expect(checkRequestOrigin({ referer: 'https://app.workaholyx.test:443/' }, ALLOWED)).toBe(
      'allowed',
    );
    expect(
      checkRequestOrigin({ referer: 'https://evil.example.test/app.workaholyx.test' }, ALLOWED),
    ).toBe('not_allowed');
  });

  it.each([
    ['a relative URL', '/boards'],
    ['not a URL', 'app.workaholyx.test'],
    ['another scheme', 'file:///home/user/page.html'],
  ])('refuses a Referer that is %s', (_name, referer) => {
    expect(checkRequestOrigin({ referer }, ALLOWED)).toBe('not_allowed');
  });

  it('reports a request with neither header (or an empty Referer) as missing', () => {
    expect(checkRequestOrigin({}, ALLOWED)).toBe('missing');
    expect(checkRequestOrigin({ referer: '' }, ALLOWED)).toBe('missing');
  });

  it('allows nothing when the allow-list is empty', () => {
    expect(checkRequestOrigin({ origin: 'https://app.workaholyx.test' }, [])).toBe('not_allowed');
  });
});
