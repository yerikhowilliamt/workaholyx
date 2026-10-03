// Test-only routes for the B0.9 validation pipe and error envelope. They live
// in src/testing/, which the build excludes, so they never exist in the API.
import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpException,
  Module,
  Param,
  Post,
  Query,
  ServiceUnavailableException,
} from '@nestjs/common';
import { fieldIssueSchema } from '@workaholyx/contracts';
import { z } from 'zod';

import { schemaDto } from '../../http/schema-dto.js';
import { Public } from '../../auth/public.decorator.js';

/** Example schema: what a real command schema in `@workaholyx/contracts` looks like. */
export const exampleBodySchema = z.object({
  title: z.string().trim().min(1).max(200),
  priority: z.enum(['LOW', 'MEDIUM', 'HIGH']),
  tags: z.array(z.string().min(1)).max(5).default([]),
});

export const exampleParamsSchema = z.object({ exampleId: z.uuid() });

class ExampleBody extends schemaDto(exampleBodySchema) {}
class ExampleParams extends schemaDto(exampleParamsSchema) {}
class ExampleQuery extends schemaDto(z.object({ limit: z.coerce.number().int().max(10) })) {}
class AsyncBody extends schemaDto(
  z.object({ name: z.string() }).refine((value) => Promise.resolve(value.name.length > 0)),
) {}
/** A schema from another workspace package, as every real route will use. */
class ContractBody extends schemaDto(fieldIssueSchema) {}

/** Message of the error the `/fail` route throws; it must never reach a response. */
export const INTERNAL_ERROR_MESSAGE =
  'secret internal detail: relation "harness_counters" at 10.0.0.7';

/** Message of the exceptions the `/throw` routes raise; it must never reach a response. */
export const EXCEPTION_MESSAGE = 'secret exception detail at 10.0.0.9';

/** Counts handler calls, so a test can prove a rejected request never reached one. */
export const handlerCalls = { count: 0 };

// Public: these tests exercise validation and logging, not the B1.8 guard.
@Public()
@Controller('__test/examples')
export class ValidationTestController {
  @Post(':exampleId')
  create(
    @Param() params: ExampleParams,
    @Body() body: ExampleBody,
  ): { params: ExampleParams; body: ExampleBody } {
    handlerCalls.count++;
    return { params, body };
  }

  @Post('unchecked/body')
  unchecked(@Body() body: unknown): unknown {
    return body;
  }

  @Get('single/:exampleId')
  single(@Param('exampleId') exampleId: string): string {
    return exampleId;
  }

  @Get('fail/now')
  fail(): never {
    throw new Error(INTERNAL_ERROR_MESSAGE);
  }

  @Get('query/typed')
  query(@Query() query: ExampleQuery): ExampleQuery {
    handlerCalls.count++;
    return query;
  }

  @Post('async/body')
  async(@Body() body: AsyncBody): AsyncBody {
    return body;
  }

  @Post('contract/body')
  contract(@Body() body: ContractBody): ContractBody {
    return body;
  }

  @Get('throw/forbidden')
  forbidden(): never {
    throw new ForbiddenException(EXCEPTION_MESSAGE);
  }

  @Get('throw/unavailable')
  unavailable(): never {
    throw new ServiceUnavailableException(EXCEPTION_MESSAGE);
  }

  @Get('throw/redirect')
  redirect(): never {
    throw new HttpException(EXCEPTION_MESSAGE, 302);
  }

  @Get('throw/string')
  throwString(): never {
    // eslint-disable-next-line @typescript-eslint/only-throw-error
    throw EXCEPTION_MESSAGE;
  }

  @Get('throw/null')
  throwNull(): never {
    // eslint-disable-next-line @typescript-eslint/only-throw-error
    throw null;
  }
}

@Module({ controllers: [ValidationTestController] })
export class ValidationTestModule {}
