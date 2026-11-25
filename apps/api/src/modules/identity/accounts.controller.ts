import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Post,
  Put,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  type AddPasswordRequest,
  addPasswordRequestSchema,
  type ChangePasswordRequest,
  changePasswordRequestSchema,
  type CurrentUser as CurrentUserModel,
  type EmailVerificationConfirmRequest,
  emailVerificationConfirmRequestSchema,
  type GoogleCredentialRequest,
  googleCredentialRequestSchema,
  type GoogleLinkStart,
  type LoginRequest,
  loginRequestSchema,
  type PasswordResetConfirmRequest,
  passwordResetConfirmRequestSchema,
  type PasswordResetRequest,
  passwordResetRequestSchema,
  type RegisterRequest,
  registerRequestSchema,
} from '@workaholyx/contracts';
import { AppConfig } from '../../common/config/config.module';
import { RateLimit, type RateLimitOptions } from '../../common/http/rate-limit';
import { AllowUnverified, Public } from '../../common/http/route-access';
import { AccountsService } from './accounts.service';
import { GoogleConfigured, GoogleService } from './google.service';
import { CurrentUser, SESSION_COOKIE } from './session.guard';
import type { FoundSession } from './sessions';

// `__Host-` requires Secure, Path=/ and no Domain. Lax: sent on top-level navigations, never on
// cross-site subrequests; state-changing requests are also checked against the site's origin.
const COOKIE_ATTRIBUTES = 'Path=/; HttpOnly; Secure; SameSite=Lax';

/** One counter for both password routes of an account. */
const PASSWORD_ACCOUNT_LIMIT: RateLimitOptions = {
  name: 'me.password.account',
  by: 'account',
  limit: 10,
  windowSeconds: 3600,
};

/** Start and link of one account share a counter: a link attempt is one start and one link. */
const GOOGLE_LINK_ACCOUNT_LIMIT: RateLimitOptions = {
  name: 'me.google-link.account',
  by: 'account',
  limit: 20,
  windowSeconds: 3600,
};

interface HeaderTarget {
  setHeader(name: string, value: string): unknown;
  status(code: number): unknown;
}

/** Registration, sign-in, sign-out, the current user, email verification, passwords and Google. */
@Controller()
export class AccountsController {
  constructor(
    private readonly accounts: AccountsService,
    private readonly google: GoogleService,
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

  @Public()
  @Post('auth/email-verification/confirm')
  @HttpCode(204)
  @RateLimit({
    name: 'auth.email-verification.confirm.ip',
    by: 'ip',
    limit: 30,
    windowSeconds: 600,
  })
  confirmEmail(
    @Body({ schema: emailVerificationConfirmRequestSchema }) input: EmailVerificationConfirmRequest,
  ): Promise<void> {
    return this.accounts.confirmEmail(input);
  }

  @AllowUnverified()
  @Post('me/email-verification')
  @HttpCode(202)
  @RateLimit({
    name: 'me.email-verification.account',
    by: 'account',
    limit: 5,
    windowSeconds: 3600,
  })
  resendVerification(@CurrentUser() session: FoundSession): Promise<void> {
    return this.accounts.resendVerification(session.userId);
  }

  @Public()
  @Post('auth/password-reset')
  @HttpCode(202)
  @RateLimit({ name: 'auth.password-reset.ip', by: 'ip', limit: 10, windowSeconds: 3600 })
  requestPasswordReset(
    @Body({ schema: passwordResetRequestSchema }) input: PasswordResetRequest,
  ): Promise<void> {
    return this.accounts.requestPasswordReset(input);
  }

  @Public()
  @Post('auth/password-reset/confirm')
  @HttpCode(204)
  @RateLimit({ name: 'auth.password-reset.confirm.ip', by: 'ip', limit: 10, windowSeconds: 600 })
  confirmPasswordReset(
    @Body({ schema: passwordResetConfirmRequestSchema }) input: PasswordResetConfirmRequest,
  ): Promise<void> {
    return this.accounts.confirmPasswordReset(input);
  }

  @Put('me/password')
  @HttpCode(204)
  @RateLimit(PASSWORD_ACCOUNT_LIMIT)
  changePassword(
    @CurrentUser() session: FoundSession,
    @Body({ schema: changePasswordRequestSchema }) input: ChangePasswordRequest,
  ): Promise<void> {
    return this.accounts.changePassword(session, input);
  }

  @Post('me/password')
  @HttpCode(204)
  @RateLimit(PASSWORD_ACCOUNT_LIMIT)
  addPassword(
    @CurrentUser() session: FoundSession,
    @Body({ schema: addPasswordRequestSchema }) input: AddPasswordRequest,
  ): Promise<void> {
    return this.accounts.addPassword(session, input);
  }

  @Public()
  @UseGuards(GoogleConfigured)
  @Post('auth/google')
  @HttpCode(201)
  @RateLimit({ name: 'auth.google.ip', by: 'ip', limit: 30, windowSeconds: 600 })
  async signInWithGoogle(
    @Body({ schema: googleCredentialRequestSchema }) input: GoogleCredentialRequest,
    @Headers('cookie') cookieHeader: string | undefined,
    @Res({ passthrough: true }) response: HeaderTarget,
  ): Promise<CurrentUserModel> {
    const { user, session, created } = await this.google.signIn(input.idToken, cookieHeader);
    // 201 for a new account, 200 for an existing one.
    if (!created) response.status(200);
    this.setSessionCookie(response, session.token);
    return user;
  }

  @UseGuards(GoogleConfigured)
  @Post('me/google-link/start')
  @HttpCode(200)
  @RateLimit(GOOGLE_LINK_ACCOUNT_LIMIT)
  startGoogleLink(@CurrentUser() session: FoundSession): Promise<GoogleLinkStart> {
    return this.google.startLink(session.userId);
  }

  @UseGuards(GoogleConfigured)
  @Post('me/google-link')
  @HttpCode(200)
  @RateLimit(GOOGLE_LINK_ACCOUNT_LIMIT)
  async linkGoogle(
    @CurrentUser() session: FoundSession,
    @Body({ schema: googleCredentialRequestSchema }) input: GoogleCredentialRequest,
    @Res({ passthrough: true }) response: HeaderTarget,
  ): Promise<CurrentUserModel> {
    const { user, session: rotated } = await this.google.link(session, input.idToken);
    this.setSessionCookie(response, rotated.token);
    return user;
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
