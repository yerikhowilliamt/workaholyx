import {
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { ApiError } from '../http/api-error.js';
import { isPublicRoute } from './public.decorator.js';
import { readSessionCookie } from './session-cookie.js';
import { type SessionContext, SessionService } from './session.service.js';

interface HttpRequest {
  headers: { cookie?: string };
}

interface HttpResponse {
  setHeader(name: string, value: string): unknown;
}

const sessions = new WeakMap<object, SessionContext>();

/**
 * Global guard (B1.8): every route requires a valid session unless it is
 * marked `@Public()`. The session found is attached to the request for
 * `@CurrentSession()`. A response to an authenticated request is never stored
 * by a shared cache (System Design §8.1). Requests for a path no route matches
 * never reach a guard and keep their 404.
 */
@Injectable()
export class AuthenticationGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessionService: SessionService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (isPublicRoute(this.reflector, context)) return true;

    const http = context.switchToHttp();
    const request = http.getRequest<HttpRequest>();
    const session = await this.sessionService.authenticate(
      readSessionCookie(request.headers.cookie),
    );
    if (session === undefined) throw new ApiError('UNAUTHENTICATED');
    sessions.set(request, session);
    http.getResponse<HttpResponse>().setHeader('cache-control', 'no-store');
    return true;
  }
}

/**
 * The session the guard authenticated for `request`; `undefined` on a public
 * route or before the guard ran. For the guards that run after it (CSRF, rate
 * limits).
 */
export function sessionOf(request: object): SessionContext | undefined {
  return sessions.get(request);
}

/** The session of the current request; only on routes the guard authenticated. */
export const CurrentSession = createParamDecorator(
  (_data: unknown, context: ExecutionContext): SessionContext => {
    const session = sessions.get(context.switchToHttp().getRequest<object>());
    // A public route asking for a session is a programming error.
    if (session === undefined) throw new Error('No authenticated session on this request');
    return session;
  },
);
