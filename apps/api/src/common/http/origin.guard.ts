import type { IncomingHttpHeaders } from 'node:http';
import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { AppConfig } from '../config/config.module';
import { ApiException } from './exception.filter';

// Every other method is checked, so an unexpected one fails closed.
const UNCHECKED_METHODS = new Set(['GET', 'HEAD']);
// Anything else, an unknown value or a repeated header included, is refused.
const ACCEPTED_FETCH_SITES = new Set(['same-origin', 'none']);

/**
 * Global and before authentication, @Public() routes included: a state-changing request is
 * refused when it sends an Origin other than PUBLIC_ORIGIN (compared exactly; it is validated
 * as a canonical origin) or a Sec-Fetch-Site other than same-origin or none. A request with
 * neither header passes. No CORS header is ever sent.
 */
@Injectable()
export class OriginGuard implements CanActivate {
  constructor(private readonly config: AppConfig) {}

  canActivate(context: ExecutionContext): boolean {
    // Socket origins are checked at the handshake (not built yet); nothing else gets through.
    if (context.getType() !== 'http') return false;
    const { method, headers } = context
      .switchToHttp()
      .getRequest<{ method: string; headers: IncomingHttpHeaders }>();
    if (UNCHECKED_METHODS.has(method)) return true;

    const origin = headers.origin;
    const site = headers['sec-fetch-site'];
    if (
      (origin !== undefined && origin !== this.config.env.publicOrigin) ||
      (site !== undefined && (typeof site !== 'string' || !ACCEPTED_FETCH_SITES.has(site)))
    ) {
      throw new ApiException('FORBIDDEN');
    }
    return true;
  }
}
