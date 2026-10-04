import { type ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';

/** Metadata key read by `CsrfGuard`. */
export const ACTS_ON_PRESENTED_SESSION = 'workaholyx:actsOnPresentedSession';

/**
 * Marks a `@Public()` route that acts on the session its cookie carries: sign-in
 * revokes it (rotation, B1.8). When the cookie belongs to a live session, the
 * CSRF guard requires that session's token, because the request carries a
 * session (B1.9 Scope; decided 2026-10-04 after a blind-spot audit). Without a
 * live session the route gets the origin check only. Public today: login and
 * Google sign-in (B1.12).
 */
export const ActsOnPresentedSession = (): MethodDecorator & ClassDecorator =>
  SetMetadata(ACTS_ON_PRESENTED_SESSION, true);

/** Whether the route handling `context` is marked `@ActsOnPresentedSession()`. */
export function actsOnPresentedSession(reflector: Reflector, context: ExecutionContext): boolean {
  return (
    reflector.getAllAndOverride<boolean | undefined>(ACTS_ON_PRESENTED_SESSION, [
      context.getHandler(),
      context.getClass(),
    ]) === true
  );
}
