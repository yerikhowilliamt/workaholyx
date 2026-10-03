import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { sessionOf } from '../auth/authentication.guard.js';
import { ENVIRONMENT, TUNING_VALUES } from '../config/config.module.js';
import type { Environment } from '../config/environment.js';
import type { TuningValues } from '../config/tuning-values.js';
import { ApiError } from '../http/api-error.js';
import { addressKey, clientAddress } from '../http/client-address.js';
import { RATE_LIMIT, type RateLimitName } from './rate-limit.decorator.js';
import { RequestRateLimiter } from './request-rate-limiter.js';

interface HttpRequest {
  headers: Record<string, string | string[] | undefined>;
  socket: { remoteAddress?: string | undefined };
}

interface HttpResponse {
  setHeader(name: string, value: string): unknown;
}

/**
 * Global guard, the last one (B1.10, System Design §7.1). An authenticated
 * request is counted per account and route (its rule, or the generous
 * default); a request on a public route with a declared rule per client IP
 * and route (`clientAddress`: forwarded only through a trusted proxy). A
 * public route without a rule (health) is not limited. Over the limit: 429
 * `RATE_LIMITED` with `Retry-After` in whole seconds, and the handler never
 * runs. Runs after the origin, authentication and CSRF guards, so a request
 * they refuse is not counted.
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly limiter: RequestRateLimiter,
    @Inject(TUNING_VALUES) private readonly tuning: TuningValues,
    @Inject(ENVIRONMENT) private readonly environment: Environment,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const http = context.switchToHttp();
    const request = http.getRequest<HttpRequest>();
    const declared = this.reflector.getAllAndOverride<RateLimitName | undefined>(RATE_LIMIT, [
      context.getHandler(),
      context.getClass(),
    ]);
    const session = sessionOf(request);
    let subject: string;
    let name: RateLimitName;
    if (session !== undefined) {
      subject = `account:${session.userId}`;
      name = declared ?? 'authenticatedDefault';
    } else if (declared !== undefined) {
      subject = `ip:${addressKey(clientAddress(request, this.environment.trustedProxyAddresses))}`;
      name = declared;
    } else {
      return true;
    }
    const route = `${context.getClass().name}.${context.getHandler().name}`;
    const decision = this.limiter.hit(`${route}|${subject}`, this.tuning.rateLimits.rules[name]);
    if (!decision.allowed) {
      const seconds = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
      http.getResponse<HttpResponse>().setHeader('retry-after', String(seconds));
      throw new ApiError('RATE_LIMITED');
    }
    return true;
  }
}
