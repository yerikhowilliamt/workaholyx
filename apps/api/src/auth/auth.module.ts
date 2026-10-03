import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';

import { IdentityModule } from '../identity/identity.module.js';
import { SecurityEventsModule } from '../security-events/security-events.module.js';
import { AuthController, MeController } from './auth.controller.js';
import { AuthenticationGuard } from './authentication.guard.js';
import { EmailVerificationService } from './email-verification.service.js';
import { LoginService } from './login.service.js';
import { RegistrationService } from './registration.service.js';
import { SessionService } from './session.service.js';

/**
 * Registration and email verification (B1.6), sessions, login, logout, the
 * current user and the global default-deny authentication guard (B1.8). HTTP
 * process only; the worker uses `IdentityModule` directly.
 */
@Module({
  imports: [IdentityModule, SecurityEventsModule],
  controllers: [AuthController, MeController],
  providers: [
    RegistrationService,
    EmailVerificationService,
    SessionService,
    LoginService,
    { provide: APP_GUARD, useClass: AuthenticationGuard },
  ],
  exports: [SessionService],
})
export class AuthModule {}
