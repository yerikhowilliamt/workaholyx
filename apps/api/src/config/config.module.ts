import { Global, Module } from '@nestjs/common';

import { CONFIGURED_VALUES_V1 } from './configured-values.js';
import { loadEnvironment } from './environment.js';

/** Injection token for the System Design §6.2 values (`ConfiguredValues`). */
export const CONFIGURED_VALUES = Symbol('CONFIGURED_VALUES');

/** Injection token for the validated environment (`Environment`). */
export const ENVIRONMENT = Symbol('ENVIRONMENT');

@Global()
@Module({
  providers: [
    { provide: CONFIGURED_VALUES, useValue: CONFIGURED_VALUES_V1 },
    { provide: ENVIRONMENT, useFactory: () => loadEnvironment(process.env) },
  ],
  exports: [CONFIGURED_VALUES, ENVIRONMENT],
})
export class ConfigModule {}
