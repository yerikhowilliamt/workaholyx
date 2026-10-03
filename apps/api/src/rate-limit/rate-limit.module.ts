import { Module } from '@nestjs/common';

import { SYSTEM_RATE_LIMIT_CLOCK } from './rate-limiter.js';
import { RATE_LIMIT_CLOCK, RequestRateLimiter } from './request-rate-limiter.js';

/**
 * Request rate limits (B1.10). The guard itself is registered as an APP_GUARD
 * in `AuthModule`, after the origin, authentication and CSRF guards, because
 * Nest runs global guards in registration order.
 */
@Module({
  providers: [{ provide: RATE_LIMIT_CLOCK, useValue: SYSTEM_RATE_LIMIT_CLOCK }, RequestRateLimiter],
  exports: [RequestRateLimiter],
})
export class RateLimitModule {}
