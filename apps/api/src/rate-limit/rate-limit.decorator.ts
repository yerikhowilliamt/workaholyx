import { SetMetadata } from '@nestjs/common';

import type { TuningValues } from '../config/tuning-values.js';

/** Metadata key read by `RateLimitGuard`. */
export const RATE_LIMIT = 'workaholyx:rateLimit';

export type RateLimitName = keyof TuningValues['rateLimits']['rules'];

/**
 * Declares the rate-limit rule of a route (B1.10; values in
 * `TUNING_VALUES.rateLimits`). On a public route the request is counted per
 * client IP; on an authenticated route per account. An authenticated route
 * without this decorator gets `authenticatedDefault`; a public route that
 * changes state must have one (`rate-limit.int-spec.ts` checks every route).
 */
export const RateLimit = (name: RateLimitName): MethodDecorator & ClassDecorator =>
  SetMetadata(RATE_LIMIT, name);
