import type { S3Client } from '@aws-sdk/client-s3';
import { Module } from '@nestjs/common';

import { ENVIRONMENT } from '../config/config.module.js';
import type { Environment } from '../config/environment.js';
import { PRISMA_CLIENT } from '../database/database.module.js';
import type { PrismaClient } from '../database/prisma-client.js';
import { S3_CLIENT } from '../storage/storage.module.js';
import { databaseProbe, type DependencyProbe, storageProbe } from './dependency-probes.js';
import {
  DEFAULT_HEALTH_OPTIONS,
  DEPENDENCY_PROBES,
  HEALTH_OPTIONS,
  ReadinessService,
} from './readiness.service.js';

/**
 * Dependency readiness of a process (API and worker). B3 adds its Redis probe
 * to `DEPENDENCY_PROBES` as a `degraded` dependency.
 */
@Module({
  providers: [
    {
      provide: DEPENDENCY_PROBES,
      inject: [PRISMA_CLIENT, S3_CLIENT, ENVIRONMENT],
      useFactory: (
        prisma: PrismaClient,
        s3: S3Client,
        environment: Environment,
      ): DependencyProbe[] => [databaseProbe(prisma), storageProbe(s3, environment.storage.bucket)],
    },
    { provide: HEALTH_OPTIONS, useValue: DEFAULT_HEALTH_OPTIONS },
    ReadinessService,
  ],
  exports: [ReadinessService],
})
export class ReadinessModule {}
