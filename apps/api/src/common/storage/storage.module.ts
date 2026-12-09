import { S3Client } from '@aws-sdk/client-s3';
import { Inject, Module, type OnModuleDestroy } from '@nestjs/common';
import { AppConfig } from '../config/config.module';
import {
  DEFAULT_STORAGE_TIME_LIMITS,
  STORAGE_TIME_LIMITS,
  StorageService,
} from './storage.service';

/**
 * The one S3 client of a process and the storage adapter over it. The readiness probe and the
 * attachment routes share the client, so a probe sees the same endpoint and credentials.
 */
@Module({
  providers: [
    StorageService,
    { provide: STORAGE_TIME_LIMITS, useValue: DEFAULT_STORAGE_TIME_LIMITS },
    {
      provide: S3Client,
      inject: [AppConfig],
      // One attempt: a probe must answer within its deadline, and an upload is retried by the
      // client as a new attempt, not behind a time limit. Without credentials the SDK uses the
      // role credentials of the deployed environment.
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
  exports: [S3Client, StorageService],
})
export class StorageModule implements OnModuleDestroy {
  constructor(@Inject(S3Client) private readonly s3: S3Client) {}

  onModuleDestroy(): void {
    this.s3.destroy();
  }
}
