// Test-only routes for the B0.10 logging tests. They live in src/testing/,
// which the build excludes, so they never exist in the API.
import { Body, Controller, Logger, Module, Post } from '@nestjs/common';
import { z } from 'zod';

import { schemaDto } from '../../http/schema-dto.js';
import { Public } from '../../auth/public.decorator.js';

class AnyBody extends schemaDto(z.looseObject({})) {}

// Public: these tests exercise validation and logging, not the B1.8 guard.
@Public()
@Controller('__test/logging')
export class LoggingTestController {
  private readonly logger = new Logger(LoggingTestController.name);

  /** Logs the request body as a structured object, the way a careless handler would. */
  @Post('log')
  log(@Body() body: AnyBody): { ok: true } {
    this.logger.log({ received: body, cardId: 'card-1' }, 'Handled test request');
    return { ok: true };
  }

  /** Logs after awaiting, the way a handler logs after a database call. */
  @Post('log-async')
  async logAsync(): Promise<{ ok: true }> {
    await new Promise((resolve) => setTimeout(resolve, 5));
    this.logger.log({ cardId: 'card-2' }, 'Handled after await');
    return { ok: true };
  }

  @Post('fail')
  fail(): never {
    throw new Error('test failure');
  }
}

@Module({ controllers: [LoggingTestController] })
export class LoggingTestModule {}
