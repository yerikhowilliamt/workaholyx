import { Module } from '@nestjs/common';

import { TokenDerivation } from './token-derivation.js';

/**
 * Identity (ERD §2.1). B1.4 adds token derivation; registration, sessions and
 * the other identity flows join it from B1.6 on.
 */
@Module({
  providers: [TokenDerivation],
  exports: [TokenDerivation],
})
export class IdentityModule {}
