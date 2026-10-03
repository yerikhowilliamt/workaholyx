import { SetMetadata } from '@nestjs/common';

/** Metadata key read by `AuthenticationGuard`. */
export const IS_PUBLIC = 'workaholyx:isPublic';

/**
 * Marks a route (or every route of a controller) as reachable without a
 * session. Every other route requires one: the authentication guard denies by
 * default (B1.8). Public today: health, registration, email verification and
 * login.
 */
export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(IS_PUBLIC, true);
