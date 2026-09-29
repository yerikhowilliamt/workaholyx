import { Module } from '@nestjs/common';

import { ConfigModule } from './config/config.module.js';
import { HttpModule } from './http/http.module.js';
import { ShutdownLogger } from './lifecycle/shutdown-logger.js';
import { LoggingModule } from './logging/logging.module.js';

/** Root module of the HTTP process. */
@Module({
  imports: [ConfigModule, LoggingModule, HttpModule],
  providers: [ShutdownLogger],
})
export class AppModule {}
