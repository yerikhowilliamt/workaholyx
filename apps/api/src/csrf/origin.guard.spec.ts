import { describe, expect, it } from '@jest/globals';
import type { ExecutionContext } from '@nestjs/common';

import { ApiError } from '../http/api-error.js';
import { testEnvironment } from '../testing/environment.js';
import { OriginGuard } from './origin.guard.js';

function contextFor(method: string, headers: Record<string, string>): ExecutionContext {
  const request = { method, headers };
  return {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

const guard = new OriginGuard(testEnvironment());

describe('OriginGuard (B1.9)', () => {
  it.each(['GET', 'HEAD', 'OPTIONS'])(
    'lets the safe method %s through without an origin',
    (method) => {
      expect(guard.canActivate(contextFor(method, {}))).toBe(true);
    },
  );

  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'PROPFIND'])(
    'treats %s as state-changing',
    (method) => {
      expect(() => guard.canActivate(contextFor(method, {}))).toThrow(ApiError);
      expect(() =>
        guard.canActivate(contextFor(method, { origin: 'https://evil.example.test' })),
      ).toThrow(ApiError);
      expect(guard.canActivate(contextFor(method, { origin: 'https://app.workaholyx.test' }))).toBe(
        true,
      );
    },
  );
});
