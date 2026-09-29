import { S3Client } from '@aws-sdk/client-s3';
import { Global, Inject, Module, type OnApplicationShutdown } from '@nestjs/common';

import { ENVIRONMENT } from '../config/config.module.js';
import type { Environment } from '../config/environment.js';

/** Injection token for the process's one `S3Client`. */
export const S3_CLIENT = Symbol('S3_CLIENT');

class StorageShutdown implements OnApplicationShutdown {
  constructor(@Inject(S3_CLIENT) private readonly s3: S3Client) {}

  onApplicationShutdown(): void {
    this.s3.destroy();
  }
}

/**
 * The S3 client (MinIO locally, AWS S3 deployed). In B0 it only serves the
 * readiness check; uploads and purges come in B2 and B5. Nothing connects until
 * the first request.
 */
@Global()
@Module({
  providers: [
    {
      provide: S3_CLIENT,
      inject: [ENVIRONMENT],
      useFactory: ({ storage }: Environment) =>
        new S3Client({
          region: storage.region,
          forcePathStyle: storage.forcePathStyle,
          ...(storage.endpoint === undefined ? {} : { endpoint: storage.endpoint }),
          ...(storage.credentials === undefined ? {} : { credentials: storage.credentials }),
        }),
    },
    StorageShutdown,
  ],
  exports: [S3_CLIENT],
})
export class StorageModule {}
