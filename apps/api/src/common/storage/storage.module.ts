import { S3Client } from '@aws-sdk/client-s3';
import { Inject, Module, type BeforeApplicationShutdown } from '@nestjs/common';
import { AppConfig } from '../config/config.module';
import { ApiLogger } from '../logging/logger.module';
import { SecurityJournal } from './security-journal';
import {
  DEFAULT_STORAGE_TIME_LIMITS,
  OperationsStorage,
  STORAGE_TIME_LIMITS,
  StorageService,
  type StorageTimeLimits,
} from './storage.service';

/**
 * The one S3 client of a process and the storage adapters over it: StorageService for the
 * attachments bucket and OperationsStorage for the operations bucket (journals, backups), with
 * the SecurityJournal that writes to the latter. The readiness probe and the attachment routes
 * share the client, so a probe sees the same endpoint and credentials. Readiness checks the
 * attachments bucket only: a deletion journal failure fails the job that writes it, which
 * retries, and a security journal failure is logged (System Design §5.4.4).
 */
@Module({
  providers: [
    {
      provide: StorageService,
      inject: [S3Client, AppConfig, STORAGE_TIME_LIMITS, ApiLogger],
      useFactory: (
        s3: S3Client,
        { env }: AppConfig,
        limits: StorageTimeLimits,
        logger: ApiLogger,
      ): StorageService => new StorageService(s3, env.s3.bucket, limits, logger),
    },
    {
      provide: OperationsStorage,
      inject: [S3Client, AppConfig, STORAGE_TIME_LIMITS, ApiLogger],
      useFactory: (
        s3: S3Client,
        { env }: AppConfig,
        limits: StorageTimeLimits,
        logger: ApiLogger,
      ): OperationsStorage => new OperationsStorage(s3, env.s3.operationsBucket, limits, logger),
    },
    SecurityJournal,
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
  exports: [S3Client, StorageService, OperationsStorage, SecurityJournal],
})
export class StorageModule implements BeforeApplicationShutdown {
  constructor(@Inject(S3Client) private readonly s3: S3Client) {}

  // After every module is destroyed, which includes closing the HTTP server once its running
  // requests are done: a download still streaming at shutdown would otherwise be cut.
  beforeApplicationShutdown(): void {
    this.s3.destroy();
  }
}
