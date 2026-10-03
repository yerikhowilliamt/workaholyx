import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';

import { ENVIRONMENT } from '../config/config.module.js';
import type { Environment } from '../config/environment.js';
import { ApiError } from '../http/api-error.js';
import { checkRequestOrigin, type OriginHeaders } from './origin-check.js';
import { SAFE_METHODS } from './safe-methods.js';

interface HttpRequest {
  method: string;
  headers: OriginHeaders;
}

/**
 * Global guard, the first one (B1.9, System Design §8.1): a state-changing
 * request on any route, public or not, must come from an allowed origin
 * (`ALLOWED_ORIGINS`). Safe methods pass. Runs before authentication, so a
 * cross-origin request learns nothing about the session either.
 */
@Injectable()
export class OriginGuard implements CanActivate {
  constructor(@Inject(ENVIRONMENT) private readonly environment: Environment) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<HttpRequest>();
    if (SAFE_METHODS.has(request.method)) return true;
    if (checkRequestOrigin(request.headers, this.environment.allowedOrigins) !== 'allowed') {
      throw new ApiError('ORIGIN_NOT_ALLOWED');
    }
    return true;
  }
}
