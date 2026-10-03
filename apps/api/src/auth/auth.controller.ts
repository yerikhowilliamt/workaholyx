import { Body, Controller, Get, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import type { CurrentUser, RegisterResponse, VerifyEmailResponse } from '@workaholyx/contracts';

import { PRISMA_CLIENT } from '../database/database.module.js';
import type { PrismaClient } from '../database/prisma-client.js';
import { LoginBody, RegisterBody, VerifyEmailBody } from './account-limits.js';
import { CurrentSession } from './authentication.guard.js';
import { EmailVerificationService } from './email-verification.service.js';
import { LoginService } from './login.service.js';
import { Public } from './public.decorator.js';
import {
  clearSessionCookie,
  type CookieResponse,
  readSessionCookie,
  setSessionCookie,
} from './session-cookie.js';
import { type SessionContext, SessionService } from './session.service.js';
import { RegistrationService } from './registration.service.js';

interface HttpRequest {
  headers: { cookie?: string };
}

/** Responses about credentials and sessions are never cached (System Design §8.1). */
function noStore(response: CookieResponse): void {
  response.setHeader('cache-control', 'no-store');
}

/**
 * Account access (PRD FR-01). Paths are proposals until the Backend Gate
 * contract (B1 micro-tasks §1).
 */
@Controller('auth')
export class AuthController {
  constructor(
    private readonly registration: RegistrationService,
    private readonly verification: EmailVerificationService,
    private readonly loginService: LoginService,
    private readonly sessions: SessionService,
  ) {}

  /** 202 with the same body whether or not the address already had an account. */
  @Public()
  @Post('register')
  @HttpCode(202)
  async register(
    @Body() body: RegisterBody,
    @Res({ passthrough: true }) response: CookieResponse,
  ): Promise<RegisterResponse> {
    noStore(response);
    await this.registration.register(body);
    return { status: 'accepted' };
  }

  @Public()
  @Post('verify-email')
  @HttpCode(200)
  async verifyEmail(
    @Body() body: VerifyEmailBody,
    @Res({ passthrough: true }) response: CookieResponse,
  ): Promise<VerifyEmailResponse> {
    noStore(response);
    await this.verification.verify(body.token);
    return { status: 'verified' };
  }

  @Public()
  @Post('login')
  @HttpCode(200)
  async login(
    @Body() body: LoginBody,
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: CookieResponse,
  ): Promise<CurrentUser> {
    noStore(response);
    const signedIn = await this.loginService.login(body, readSessionCookie(request.headers.cookie));
    setSessionCookie(response, signedIn.secret, this.sessions.cookieMaxAgeMs);
    return signedIn.user;
  }

  /**
   * Requires the session it ends. Idempotent: the session is revoked once and
   * one SESSION_REVOKED event is published; a later request with the same
   * cookie is no longer signed in (401) and changes nothing.
   */
  @Post('logout')
  @HttpCode(204)
  async logout(
    @CurrentSession() session: SessionContext,
    @Res({ passthrough: true }) response: CookieResponse,
  ): Promise<void> {
    await this.sessions.revoke(session.sessionId);
    clearSessionCookie(response);
  }
}

/** The signed-in user (B1.8). */
@Controller('me')
export class MeController {
  constructor(@Inject(PRISMA_CLIENT) private readonly db: PrismaClient) {}

  @Get()
  async me(@CurrentSession() session: SessionContext): Promise<CurrentUser> {
    const rows = await this.db.$queryRaw<CurrentUser[]>`
      SELECT id::text AS "userId", name, email::text AS email
      FROM users WHERE id = ${session.userId}::uuid`;
    const user = rows[0];
    // Users are never deleted (ERD §5.1, ON DELETE RESTRICT), so a valid session has its user.
    if (user === undefined) throw new Error('The session user does not exist');
    return user;
  }
}
