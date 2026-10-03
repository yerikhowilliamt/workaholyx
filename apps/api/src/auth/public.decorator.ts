import { type ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';

/** Metadata key read by `AuthenticationGuard`. */
export const IS_PUBLIC = 'workaholyx:isPublic';

/**
 * Marks a route (or every route of a controller) as reachable without a
 * session. Every other route requires one: the authentication guard denies by
 * default (B1.8). Public today: health, registration, email verification,
 * login and the two password-reset routes. A public route that changes state
 * is still subject to the origin check (B1.9) and needs a rate limit (B1.10).
 */
export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(IS_PUBLIC, true);

/** Whether the route handling `context` is marked `@Public()`. */
export function isPublicRoute(reflector: Reflector, context: ExecutionContext): boolean {
  return (
    reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC, [
      context.getHandler(),
      context.getClass(),
    ]) === true
  );
}
