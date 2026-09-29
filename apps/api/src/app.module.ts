import { Module } from '@nestjs/common';

import { ConfigModule } from './config/config.module.js';
import { DatabaseModule } from './database/database.module.js';
import { HealthModule } from './health/health.module.js';
import { HttpModule } from './http/http.module.js';
import { ShutdownLogger } from './lifecycle/shutdown-logger.js';
import { LoggingModule } from './logging/logging.module.js';
import { StorageModule } from './storage/storage.module.js';

/** Root module of the HTTP process. */
@Module({
  imports: [ConfigModule, LoggingModule, DatabaseModule, StorageModule, HttpModule, HealthModule],
  providers: [ShutdownLogger],
})
export class AppModule {}
