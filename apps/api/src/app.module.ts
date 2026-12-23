import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { ConfigModule } from './common/config/config.module';
import { DatabaseModule } from './common/database/database.module';
import { HealthModule } from './common/health/health.module';
import {
  ClientVersionGuard,
  minimumClientVersionProvider,
} from './common/http/client-version.guard';
import { EnvelopeInterceptor } from './common/http/envelope.interceptor';
import { HttpExceptionFilter } from './common/http/exception.filter';
import { OriginGuard } from './common/http/origin.guard';
import { RateLimitGuard, RateLimitInterceptor, RateLimitModule } from './common/http/rate-limit';
import { LoggerModule } from './common/logging/logger.module';
import { ZodValidationPipe } from './common/validation/zod-validation.pipe';
import { CardsModule } from './modules/cards/cards.module';
import { DiscussionModule } from './modules/discussion/discussion.module';
import { DisputesModule } from './modules/disputes/disputes.module';
import { IdentityModule } from './modules/identity/identity.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { OperationsModule } from './modules/operations/operations.module';
import { OrganizationsModule } from './modules/organizations/organizations.module';
import { RealtimeModule } from './modules/realtime/realtime.module';
import { SessionGuard } from './modules/identity/session.guard';
import { WorkspacesModule } from './modules/workspaces/workspaces.module';

// Global guards and interceptors run in the order they are registered: origin check, per-IP
// limits (so 401 and outdated-client answers count), client version, session, then per-account
// limits.
@Module({
  imports: [
    LoggerModule,
    ConfigModule,
    DatabaseModule,
    HealthModule,
    RateLimitModule,
    IdentityModule,
    OrganizationsModule,
    WorkspacesModule,
    OperationsModule,
    CardsModule,
    DiscussionModule,
    DisputesModule,
    NotificationsModule,
    RealtimeModule,
  ],
  providers: [
    { provide: APP_PIPE, useClass: ZodValidationPipe },
    { provide: APP_INTERCEPTOR, useClass: EnvelopeInterceptor },
    { provide: APP_INTERCEPTOR, useClass: RateLimitInterceptor },
    { provide: APP_FILTER, useClass: HttpExceptionFilter },
    { provide: APP_GUARD, useClass: OriginGuard },
    { provide: APP_GUARD, useClass: RateLimitGuard },
    minimumClientVersionProvider,
    { provide: APP_GUARD, useClass: ClientVersionGuard },
    { provide: APP_GUARD, useClass: SessionGuard },
  ],
})
export class AppModule {}
