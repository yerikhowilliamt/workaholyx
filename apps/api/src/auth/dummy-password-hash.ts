import { randomBytes } from 'node:crypto';

import { Injectable, type OnModuleInit } from '@nestjs/common';

import { PasswordHasher } from '../identity/password-hasher.js';

/**
 * A hash of a random password nobody knows, made with the current parameters
 * when the module starts (B1.8). Sign-in and password change verify against it
 * when an account has no password, so that answer costs the same Argon2id work
 * as a wrong password and its timing does not reveal which.
 */
@Injectable()
export class DummyPasswordHash implements OnModuleInit {
  private hash: string | undefined;

  constructor(private readonly hasher: PasswordHasher) {}

  async onModuleInit(): Promise<void> {
    this.hash = await this.hasher.hash(randomBytes(32).toString('base64url'));
  }

  /** Runs one verification against the dummy hash; the result is always false. */
  async verify(password: string): Promise<void> {
    if (this.hash === undefined) throw new Error('DummyPasswordHash is not initialized');
    await this.hasher.verify(password, this.hash);
  }
}
