import { type INestApplicationContext, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ConfigModule } from './common/config/config.module';
import { DatabaseModule } from './common/database/database.module';

// Nest 12 exports this options type only from '@nestjs/common/internal', so it is taken
// from the public factory signature instead.
type WorkerContextOptions = Parameters<typeof NestFactory.createApplicationContext>[1];

// The worker's root module. It shares domain code with the API but has no HTTP or
// Socket.IO layer (System Design §3, ADR-0001). The durable job runner arrives in B2.
@Module({
  imports: [ConfigModule, DatabaseModule],
})
export class WorkerModule {}

/**
 * Creates the worker as a standalone application context: dependency injection and
 * lifecycle hooks only, no HTTP adapter and no listener. ConfigModule validates the
 * environment here; by default Nest then logs the error and exits with code 1. Tests pass
 * `abortOnError: false` to get a rejected promise instead.
 */
export function createWorkerContext(
  options?: WorkerContextOptions,
): Promise<INestApplicationContext> {
  return NestFactory.createApplicationContext(WorkerModule, options);
}
