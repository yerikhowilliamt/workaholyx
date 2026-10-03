// Test-only routes for the B1.10 rate-limit guard, with handler call counters
// so a test can prove a refused request never reached its handler. They live
// in src/testing/, which the build excludes, so they never exist in the API.
import { Controller, Get, HttpCode, Module, Post } from '@nestjs/common';

import { Public } from '../../auth/public.decorator.js';
import { RateLimit } from '../../rate-limit/rate-limit.decorator.js';

export const rateLimitHandlerCalls = {
  publicA: 0,
  publicB: 0,
  accountA: 0,
  accountB: 0,
  reset(): void {
    this.publicA = 0;
    this.publicB = 0;
    this.accountA = 0;
    this.accountB = 0;
  },
};

@Controller('__test/rate-limit')
export class RateLimitTestController {
  /** Public, counted per client IP under the `login` rule. */
  @Public()
  @RateLimit('login')
  @Post('public-a')
  @HttpCode(200)
  publicA(): { ok: true } {
    rateLimitHandlerCalls.publicA++;
    return { ok: true };
  }

  /** Same rule as public-a, another route: counted separately. */
  @Public()
  @RateLimit('login')
  @Post('public-b')
  @HttpCode(200)
  publicB(): { ok: true } {
    rateLimitHandlerCalls.publicB++;
    return { ok: true };
  }

  /** Authenticated, no declaration: the default rule per account and route. */
  @Get('account-a')
  accountA(): { ok: true } {
    rateLimitHandlerCalls.accountA++;
    return { ok: true };
  }

  @Get('account-b')
  accountB(): { ok: true } {
    rateLimitHandlerCalls.accountB++;
    return { ok: true };
  }
}

@Module({ controllers: [RateLimitTestController] })
export class RateLimitTestModule {}
