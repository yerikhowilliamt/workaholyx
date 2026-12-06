import { Module } from '@nestjs/common';
import { StorageModule } from '../storage/storage.module';
import { HealthController } from './health.controller';
import {
  DEFAULT_HEALTH_CHECK_TIMEOUTS,
  HEALTH_CHECK_TIMEOUTS,
  HealthService,
} from './health.service';

@Module({
  imports: [StorageModule],
  controllers: [HealthController],
  providers: [
    HealthService,
    { provide: HEALTH_CHECK_TIMEOUTS, useValue: DEFAULT_HEALTH_CHECK_TIMEOUTS },
  ],
  exports: [HealthService],
})
export class HealthModule {}
