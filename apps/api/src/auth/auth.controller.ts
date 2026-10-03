import { Body, Controller, Get, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import type {
  CurrentUser,
  PasswordResetConfirmResponse,
  PasswordResetRequestResponse,
  RegisterResponse,
  SessionUser,
  VerifyEmailResponse,
} from '@workaholyx/contracts';

import { PRISMA_CLIENT } from '../database/database.module.js';
import type { PrismaClient } from '../database/prisma-client.js';
import { CsrfTokens } from '../csrf/csrf-token.js';
import { RateLimit } from '../rate-limit/rate-limit.decorator.js';
import {
  LoginBody,
  PasswordChangeBody,
  PasswordResetConfirmBody,
  PasswordResetRequestBody,
  RegisterBody,
  VerifyEmailBody,
} from './account-limits.js';
import { CurrentSession } from './authentication.guard.js';
import { EmailVerificationService } from './email-verification.service.js';
import { LoginService } from './login.service.js';
import { PasswordChangeService } from './password-change.service.js';
import { PasswordResetService } from './password-reset.service.js';
import { ActsOnPresentedSession } from './presented-session.decorator.js';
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
    private readonly csrfTokens: CsrfTokens,
    private readonly passwordReset: PasswordResetService,
  ) {}

  /** 202 with the same body whether or not the address already had an account. */
  @Public()
  @RateLimit('register')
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
  @RateLimit('verifyEmail')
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
  @ActsOnPresentedSession()
  @RateLimit('login')
  @Post('login')
  @HttpCode(200)
  async login(
    @Body() body: LoginBody,
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: CookieResponse,
  ): Promise<SessionUser> {
    noStore(response);
    const signedIn = await this.loginService.login(body, readSessionCookie(request.headers.cookie));
    setSessionCookie(response, signedIn.secret, this.sessions.cookieMaxAgeMs);
    return { ...signedIn.user, csrfToken: this.csrfTokens.tokenFor(signedIn.sessionId) };
  }

  /**
   * 202 with the same body for an unknown address, an account without a
   * password (Google only) and a password account; only the last gets an email
   * (B1.11).
   */
  @Public()
  @RateLimit('passwordResetRequest')
  @Post('password-reset/request')
  @HttpCode(202)
  async requestPasswordReset(
    @Body() body: PasswordResetRequestBody,
    @Res({ passthrough: true }) response: CookieResponse,
  ): Promise<PasswordResetRequestResponse> {
    noStore(response);
    await this.passwordReset.request(body.email);
    return { status: 'accepted' };
  }

  /** Sets the new password and signs the account out everywhere (B1.11). */
  @Public()
  @RateLimit('passwordResetConfirm')
  @Post('password-reset/confirm')
  @HttpCode(200)
  async confirmPasswordReset(
    @Body() body: PasswordResetConfirmBody,
    @Res({ passthrough: true }) response: CookieResponse,
  ): Promise<PasswordResetConfirmResponse> {
    noStore(response);
    await this.passwordReset.confirm(body.token, body.newPassword);
    return { status: 'reset' };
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

/** The signed-in user (B1.8) and the session's CSRF token (B1.9). */
@Controller('me')
export class MeController {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly db: PrismaClient,
    private readonly csrfTokens: CsrfTokens,
  ) {}

  @Get()
  async me(@CurrentSession() session: SessionContext): Promise<SessionUser> {
    const user = await readCurrentUser(this.db, session.userId);
    return { ...user, csrfToken: this.csrfTokens.tokenFor(session.sessionId) };
  }
}

async function readCurrentUser(db: PrismaClient, userId: string): Promise<CurrentUser> {
  const rows = await db.$queryRaw<CurrentUser[]>`
    SELECT id::text AS "userId", name, email::text AS email
    FROM users WHERE id = ${userId}::uuid`;
  const user = rows[0];
  // Users are never deleted (ERD §5.1, ON DELETE RESTRICT), so a valid session has its user.
  if (user === undefined) throw new Error('The session user does not exist');
  return user;
}

/** The signed-in user's own account (B1.11). */
@Controller('account')
export class AccountController {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly db: PrismaClient,
    private readonly passwordChange: PasswordChangeService,
    private readonly sessions: SessionService,
    private readonly csrfTokens: CsrfTokens,
  ) {}

  /**
   * Changes the password, revokes every other session and replaces this one:
   * the response sets a new session cookie and carries the new CSRF token.
   */
  @RateLimit('passwordChange')
  @Post('password/change')
  @HttpCode(200)
  async changePassword(
    @CurrentSession() session: SessionContext,
    @Body() body: PasswordChangeBody,
    @Res({ passthrough: true }) response: CookieResponse,
  ): Promise<SessionUser> {
    const created = await this.passwordChange.change(session, body);
    setSessionCookie(response, created.secret, this.sessions.cookieMaxAgeMs);
    const user = await readCurrentUser(this.db, session.userId);
    return { ...user, csrfToken: this.csrfTokens.tokenFor(created.sessionId) };
  }
}
