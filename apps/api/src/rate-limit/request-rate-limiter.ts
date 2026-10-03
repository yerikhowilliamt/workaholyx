import { Inject, Injectable } from '@nestjs/common';

import { TUNING_VALUES } from '../config/config.module.js';
import type { RateLimitRule, TuningValues } from '../config/tuning-values.js';
import {
  FixedWindowRateLimiter,
  type RateLimitClock,
  type RateLimitDecision,
} from './rate-limiter.js';

/** Injection token for the limiter's clock; tests replace it with a fake one. */
export const RATE_LIMIT_CLOCK = Symbol('RATE_LIMIT_CLOCK');

/** The one set of counters of this process (in memory: see rate-limiter.ts). */
@Injectable()
export class RequestRateLimiter {
  private readonly limiter: FixedWindowRateLimiter;

  constructor(
    @Inject(TUNING_VALUES) tuning: TuningValues,
    @Inject(RATE_LIMIT_CLOCK) clock: RateLimitClock,
  ) {
    this.limiter = new FixedWindowRateLimiter(
      {
        maxBuckets: tuning.rateLimits.maxBuckets,
        sweepIntervalMs: tuning.rateLimits.sweepIntervalMs,
      },
      clock,
    );
  }

  hit(key: string, rule: RateLimitRule): RateLimitDecision {
    return this.limiter.hit(key, rule);
  }
}
