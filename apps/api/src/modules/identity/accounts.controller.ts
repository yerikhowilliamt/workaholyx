import { Body, Controller, Get, Headers, HttpCode, Post, Res } from '@nestjs/common';
import {
  type CurrentUser as CurrentUserModel,
  type LoginRequest,
  loginRequestSchema,
  type RegisterRequest,
  registerRequestSchema,
} from '@workaholyx/contracts';
import { AppConfig } from '../../common/config/config.module';
import { RateLimit } from '../../common/http/rate-limit';
import { AllowUnverified, Public } from '../../common/http/route-access';
import { AccountsService } from './accounts.service';
import { CurrentUser, SESSION_COOKIE } from './session.guard';
import type { FoundSession } from './sessions';

// `__Host-` requires Secure, Path=/ and no Domain. Lax: sent on top-level navigations, never on
// cross-site subrequests; state-changing requests are also checked against the site's origin.
const COOKIE_ATTRIBUTES = 'Path=/; HttpOnly; Secure; SameSite=Lax';

interface HeaderTarget {
  setHeader(name: string, value: string): unknown;
}

/** Registration, sign-in, sign-out and the current user. */
@Controller()
export class AccountsController {
  constructor(
    private readonly accounts: AccountsService,
    private readonly config: AppConfig,
  ) {}

  @Public()
  @Post('auth/register')
  @RateLimit({ name: 'auth.register.ip', by: 'ip', limit: 10, windowSeconds: 3600 })
  async register(
    @Body({ schema: registerRequestSchema }) input: RegisterRequest,
    @Res({ passthrough: true }) response: HeaderTarget,
  ): Promise<CurrentUserModel> {
    const { user, session } = await this.accounts.register(input);
    this.setSessionCookie(response, session.token);
    return user;
  }

  @Public()
  @Post('auth/login')
  @HttpCode(200)
  @RateLimit({ name: 'auth.login.ip', by: 'ip', limit: 30, windowSeconds: 600 })
  async login(
    @Body({ schema: loginRequestSchema }) input: LoginRequest,
    @Headers('cookie') cookieHeader: string | undefined,
    @Res({ passthrough: true }) response: HeaderTarget,
  ): Promise<CurrentUserModel> {
    const { user, session } = await this.accounts.login(input, cookieHeader);
    this.setSessionCookie(response, session.token);
    return user;
  }

  @AllowUnverified()
  @Post('auth/logout')
  @HttpCode(204)
  async logout(
    @CurrentUser() session: FoundSession,
    @Res({ passthrough: true }) response: HeaderTarget,
  ): Promise<void> {
    await this.accounts.logout(session);
    response.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Max-Age=0; ${COOKIE_ATTRIBUTES}`);
  }

  @AllowUnverified()
  @Get('me')
  me(@CurrentUser() session: FoundSession): Promise<CurrentUserModel> {
    return this.accounts.currentUser(session.userId);
  }

  // Max-Age is the session's absolute lifetime, so the cookie never outlives its session. The
  // idle lifetime is enforced by the server only.
  private setSessionCookie(response: HeaderTarget, token: string): void {
    const maxAge = String(this.config.values.sessions.absoluteExpirySeconds);
    response.setHeader(
      'Set-Cookie',
      `${SESSION_COOKIE}=${token}; Max-Age=${maxAge}; ${COOKIE_ATTRIBUTES}`,
    );
  }
}
