import { Module } from '@nestjs/common';
import { AccountsController } from './accounts.controller';
import { AccountsService } from './accounts.service';
import { googleKeySetProvider } from './google-id-token';
import { GoogleService } from './google.service';

/** Account and Google routes. The session guard stays global, registered by the application module. */
@Module({
  controllers: [AccountsController],
  providers: [AccountsService, GoogleService, googleKeySetProvider],
})
export class IdentityModule {}
