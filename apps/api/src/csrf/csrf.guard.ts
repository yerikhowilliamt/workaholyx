import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { CSRF_HEADER } from '@workaholyx/contracts';

import { sessionOf } from '../auth/authentication.guard.js';
import { actsOnPresentedSession } from '../auth/presented-session.decorator.js';
import { isPublicRoute } from '../auth/public.decorator.js';
import { readSessionCookie } from '../auth/session-cookie.js';
import { SessionService } from '../auth/session.service.js';
import { ApiError } from '../http/api-error.js';
import { CsrfTokens } from './csrf-token.js';
import { SAFE_METHODS } from './safe-methods.js';

interface HttpRequest {
  method: string;
  headers: Record<string, string | string[] | undefined>;
}

/**
 * Global guard after authentication (B1.9): a state-changing request that
 * carries a session must carry that session's CSRF token in `X-CSRF-Token`.
 * That is every route not marked `@Public()` (the authentication guard has
 * found the session), and a public route marked `@ActsOnPresentedSession()`
 * (login) when its cookie belongs to a live session. Other public routes
 * (registration, verification, password reset) act on no session and get the
 * origin check only, as does login without a live session. The header is
 * redacted in logs (its name contains "token", ERR-016).
 */
@Injectable()
export class CsrfGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: CsrfTokens,
    private readonly sessions: SessionService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<HttpRequest>();
    if (SAFE_METHODS.has(request.method)) return true;
    const sessionId = isPublicRoute(this.reflector, context)
      ? await this.presentedSessionId(context, request)
      : this.authenticatedSessionId(request);
    if (sessionId === undefined) return true;
    if (!this.tokens.matches(sessionId, request.headers[CSRF_HEADER])) {
      throw new ApiError('CSRF_TOKEN_INVALID');
    }
    return true;
  }

  private authenticatedSessionId(request: HttpRequest): string {
    const session = sessionOf(request);
    // The authentication guard runs first and rejects a request without a session.
    if (session === undefined) throw new Error('CsrfGuard ran before AuthenticationGuard');
    return session.sessionId;
  }

  /** The live session the cookie of a public route carries, when the route acts on it. */
  private async presentedSessionId(
    context: ExecutionContext,
    request: HttpRequest,
  ): Promise<string | undefined> {
    if (!actsOnPresentedSession(this.reflector, context)) return undefined;
    const cookie = request.headers.cookie;
    const session = await this.sessions.findLive(
      readSessionCookie(typeof cookie === 'string' ? cookie : undefined),
    );
    return session?.sessionId;
  }
}
