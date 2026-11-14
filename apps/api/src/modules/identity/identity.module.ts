import { Module } from '@nestjs/common';
import { AccountsController } from './accounts.controller';
import { AccountsService } from './accounts.service';

/** Account routes. The session guard stays global, registered by the application module. */
@Module({
  controllers: [AccountsController],
  providers: [AccountsService],
})
export class IdentityModule {}
