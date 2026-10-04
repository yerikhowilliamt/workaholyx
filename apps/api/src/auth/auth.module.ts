import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';

import { CsrfGuard } from '../csrf/csrf.guard.js';
import { CsrfTokens } from '../csrf/csrf-token.js';
import { OriginGuard } from '../csrf/origin.guard.js';
import { ENVIRONMENT } from '../config/config.module.js';
import type { Environment } from '../config/environment.js';
import { GoogleAuthIdTokenVerifier } from '../identity/google-auth-id-token-verifier.js';
import { GoogleIdTokenVerifier } from '../identity/google-id-token-verifier.js';
import { IdentityModule } from '../identity/identity.module.js';
import { RateLimitGuard } from '../rate-limit/rate-limit.guard.js';
import { RateLimitModule } from '../rate-limit/rate-limit.module.js';
import { SecurityEventsModule } from '../security-events/security-events.module.js';
import { AccountController, AuthController, MeController } from './auth.controller.js';
import { AuthenticationGuard } from './authentication.guard.js';
import { DummyPasswordHash } from './dummy-password-hash.js';
import { EmailVerificationService } from './email-verification.service.js';
import { GoogleLinkService } from './google-link.service.js';
import { GoogleSignInService } from './google-sign-in.service.js';
import { LoginService } from './login.service.js';
import { PasswordAddService } from './password-add.service.js';
import { PasswordChangeService } from './password-change.service.js';
import { PasswordResetService } from './password-reset.service.js';
import { RegistrationService } from './registration.service.js';
import { SessionService } from './session.service.js';

/**
 * Registration and email verification (B1.6), sessions, login, logout, the
 * current user and the global default-deny authentication guard (B1.8), the
 * origin and CSRF guards (B1.9), the rate-limit guard (B1.10), password reset
 * and change (B1.11), Google sign-in (B1.12), adding a password and linking
 * Google (B1.13). HTTP process only; the worker uses `IdentityModule`
 * directly.
 *
 * The global guards run in the order of the APP_GUARD providers below, which
 * is why they are all registered here: origin first (every state-changing
 * request), then authentication (sets the session), then CSRF (needs the
 * session), then rate limits (counted per account once the session is known;
 * a request an earlier guard refused is not counted). `csrf.int-spec.ts` and
 * `rate-limit.int-spec.ts` prove the order.
 */
@Module({
  imports: [IdentityModule, SecurityEventsModule, RateLimitModule],
  controllers: [AuthController, MeController, AccountController],
  providers: [
    RegistrationService,
    EmailVerificationService,
    SessionService,
    DummyPasswordHash,
    LoginService,
    PasswordResetService,
    PasswordChangeService,
    GoogleSignInService,
    PasswordAddService,
    GoogleLinkService,
    {
      provide: GoogleIdTokenVerifier,
      inject: [ENVIRONMENT],
      useFactory: (environment: Environment) =>
        new GoogleAuthIdTokenVerifier(environment.googleClientId),
    },
    CsrfTokens,
    { provide: APP_GUARD, useClass: OriginGuard },
    { provide: APP_GUARD, useClass: AuthenticationGuard },
    { provide: APP_GUARD, useClass: CsrfGuard },
    { provide: APP_GUARD, useClass: RateLimitGuard },
  ],
  exports: [SessionService],
})
export class AuthModule {}
