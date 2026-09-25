import { Module } from '@nestjs/common';

import { ConfigModule } from './config/config.module.js';
import { ShutdownLogger } from './lifecycle/shutdown-logger.js';

/** Root module of the HTTP process. */
@Module({
  imports: [ConfigModule],
  providers: [ShutdownLogger],
})
export class AppModule {}
