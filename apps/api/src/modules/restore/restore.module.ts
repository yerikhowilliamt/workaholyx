import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '../../common/config/config.module';
import { DatabaseModule } from '../../common/database/database.module';
import { ApiLogger, createJsonLogger } from '../../common/logging/logger.module';
import { StorageModule } from '../../common/storage/storage.module';
import { RestoreSteps } from './restore-steps';

/** The label of the restore tool's log lines, beside `workaholyx-api` and `workaholyx-worker`. */
export const RESTORE_SERVICE = 'workaholyx-restore';

/** The tool's logger: the shared policy (JSON, redaction) under its own label, on standard output. */
export const restoreLogger = new ApiLogger(createJsonLogger(process.stdout, RESTORE_SERVICE));

@Global()
@Module({
  providers: [{ provide: ApiLogger, useValue: restoreLogger }],
  exports: [ApiLogger],
})
class RestoreLoggerModule {}

/**
 * The restore tool: the database, the S3 client and the reconciliation steps only. No job runner,
 * no HTTP adapter and no Socket.IO server, so nothing is admitted while it runs.
 */
@Module({
  imports: [RestoreLoggerModule, ConfigModule, DatabaseModule, StorageModule],
  providers: [RestoreSteps],
})
export class RestoreModule {}
