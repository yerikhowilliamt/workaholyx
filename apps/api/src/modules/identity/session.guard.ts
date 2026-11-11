import type { IncomingHttpHeaders } from 'node:http';
import {
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppConfig } from '../../common/config/config.module';
import { PrismaService } from '../../common/database/prisma.service';
import { ApiException } from '../../common/http/exception.filter';
import { ALLOW_UNVERIFIED_ROUTE, PUBLIC_ROUTE } from '../../common/http/route-access';
import { findSession, type FoundSession, touchSession } from './sessions';

/** The session cookie. `__Host-`: Secure, no Domain, Path=/ (set by the routes that sign in). */
export const SESSION_COOKIE = '__Host-workaholyx-session';

/** Space or tab: the only whitespace trimmed around a cookie pair. */
const isBlank = (code: number): boolean => code === 0x20 || code === 0x09;

/**
 * The raw value of the session cookie in a Cookie header, or null when it is absent or sent
 * more than once (Node joins repeated Cookie headers with "; "). The value is not checked
 * here: findSession rejects anything that is not a session token before it queries.
 */
export function readSessionToken(cookieHeader: string | undefined): string | null {
  if (cookieHeader === undefined) return null;
  let found: string | null = null;
  for (const pair of cookieHeader.split(';')) {
    // By index, not a regex: /[ \t]+$/ rescans a long run of spaces from every start position,
    // which is quadratic on a header an anonymous caller chooses.
    let start = 0;
    let end = pair.length;
    while (start < end && isBlank(pair.charCodeAt(start))) start += 1;
    while (end > start && isBlank(pair.charCodeAt(end - 1))) end -= 1;
    const trimmed = pair.slice(start, end);
    const equals = trimmed.indexOf('=');
    if (equals === -1 || trimmed.slice(0, equals) !== SESSION_COOKIE) continue;
    // A __Host- cookie cannot legitimately appear twice, so a duplicate means no session.
    if (found !== null) return null;
    found = trimmed.slice(equals + 1);
  }
  return found;
}

const users = new WeakMap<object, FoundSession>();

/** The session the guard admitted for this request; undefined on a route without one. */
export function sessionOf(request: object): FoundSession | undefined {
  return users.get(request);
}

/**
 * Global and fail closed: a route needs a valid session unless it is @Public(), and a verified
 * email unless it is @AllowUnverified(). Lookup and touch are single statements of their own,
 * before the handler's work, so they never run inside a business transaction.
 */
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // Socket authentication is not built yet; nothing other than HTTP gets through.
    if (context.getType() !== 'http') return false;
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC_ROUTE, targets)) return true;

    const request = context.switchToHttp().getRequest<{ headers: IncomingHttpHeaders }>();
    const token = readSessionToken(request.headers.cookie);
    const session = token === null ? null : await findSession(this.prisma, this.config, token);
    if (session === null) throw new ApiException('UNAUTHENTICATED');
    // false within the hour, or when a revocation committed after findSession: that one
    // request still passes, the next one is refused.
    await touchSession(this.prisma, this.config, session.sessionId);
    if (
      !session.emailVerified &&
      !this.reflector.getAllAndOverride<boolean>(ALLOW_UNVERIFIED_ROUTE, targets)
    ) {
      throw new ApiException('EMAIL_NOT_VERIFIED');
    }
    users.set(request, session);
    return true;
  }
}

/** The signed-in user. On a route without a session (a @Public() one) it is a server error. */
export const CurrentUser = createParamDecorator((_data: unknown, context: ExecutionContext) => {
  const session = users.get(context.switchToHttp().getRequest<object>());
  if (session === undefined) throw new Error('@CurrentUser() used on a route without a session.');
  return session;
});
