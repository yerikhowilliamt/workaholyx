import { Module } from '@nestjs/common';

import { Argon2PasswordHasher } from './argon2-password-hasher.js';
import { PasswordHasher } from './password-hasher.js';
import { TokenDerivation } from './token-derivation.js';

/**
 * Identity (ERD §2.1). B1.4 adds token derivation, B1.5 the password hasher;
 * registration, sessions and the other identity flows join it from B1.6 on.
 */
@Module({
  providers: [TokenDerivation, { provide: PasswordHasher, useClass: Argon2PasswordHasher }],
  exports: [TokenDerivation, PasswordHasher],
})
export class IdentityModule {}
