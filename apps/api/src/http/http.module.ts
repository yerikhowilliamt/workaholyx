import { Module } from '@nestjs/common';
import { APP_FILTER, APP_PIPE } from '@nestjs/core';

import { ErrorEnvelopeFilter } from './error-envelope.filter.js';
import { SchemaValidationPipe } from './schema-validation.pipe.js';

/** Request validation and the error envelope for every HTTP route (B0.9). */
@Module({
  providers: [
    { provide: APP_PIPE, useClass: SchemaValidationPipe },
    { provide: APP_FILTER, useClass: ErrorEnvelopeFilter },
  ],
})
export class HttpModule {}
