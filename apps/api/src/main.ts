import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { AppConfig } from './common/config/config.module';
import { apiLogger } from './common/logging/logger.module';
import { registerRequestId } from './common/middleware/request-id.middleware';

async function bootstrap(): Promise<void> {
  // ConfigModule validates the environment while the app is created; an invalid
  // environment makes Nest log the error and exit with code 1.
  const app = await NestFactory.create(AppModule, { logger: apiLogger });
  // Only a proxy listed in TRUSTED_PROXY_ADDRESSES may supply the request ID; with the
  // default empty list, every request gets a fresh ID.
  registerRequestId(app, { trustedProxies: app.get(AppConfig).env.trustedProxyAddresses });
  // On SIGTERM/SIGINT, close the app and exit 0. Without useProcessExit, Nest re-raises
  // the signal after closing, so the process ends with 143 instead.
  app.enableShutdownHooks([], { useProcessExit: true });
  try {
    await app.listen(app.get(AppConfig).env.port);
  } catch (error: unknown) {
    await app.close();
    throw error;
  }
}

void bootstrap().catch((error: unknown) => {
  apiLogger.error(error);
  process.exitCode = 1;
});
