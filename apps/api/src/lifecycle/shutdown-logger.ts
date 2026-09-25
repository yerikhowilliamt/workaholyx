import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';

/** Logs when the shutdown hooks have run, so a clean stop is observable. */
@Injectable()
export class ShutdownLogger implements OnApplicationShutdown {
  private readonly logger = new Logger('Shutdown');

  onApplicationShutdown(signal?: string): void {
    this.logger.log(`Shutdown hooks completed (signal: ${signal ?? 'none'})`);
  }
}
