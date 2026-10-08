import { S3Client } from '@aws-sdk/client-s3';
import { Inject, Module, type OnModuleDestroy } from '@nestjs/common';
import { AppConfig } from '../config/config.module';
import { HealthController } from './health.controller';
import {
  DEFAULT_HEALTH_CHECK_TIMEOUTS,
  HEALTH_CHECK_TIMEOUTS,
  HealthService,
} from './health.service';

@Module({
  controllers: [HealthController],
  providers: [
    HealthService,
    { provide: HEALTH_CHECK_TIMEOUTS, useValue: DEFAULT_HEALTH_CHECK_TIMEOUTS },
    {
      provide: S3Client,
      inject: [AppConfig],
      // One attempt: a probe must answer within its deadline, not retry behind it. Without
      // credentials the SDK uses the role credentials of the deployed environment.
      useFactory: ({ env: { s3 } }: AppConfig): S3Client =>
        new S3Client({
          region: s3.region,
          endpoint: s3.endpoint,
          forcePathStyle: s3.forcePathStyle,
          // A copy: the SDK writes to the object it is given, and the configuration is frozen.
          credentials: s3.credentials === undefined ? undefined : { ...s3.credentials },
          maxAttempts: 1,
        }),
    },
  ],
  exports: [HealthService],
})
export class HealthModule implements OnModuleDestroy {
  constructor(@Inject(S3Client) private readonly s3: S3Client) {}

  onModuleDestroy(): void {
    this.s3.destroy();
  }
}
