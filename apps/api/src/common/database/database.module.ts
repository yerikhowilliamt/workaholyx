import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service';

// Global, so every module (API and worker) injects PrismaService without importing this module.
@Global()
@Module({
  providers: [PrismaService],
  exports: [PrismaService],
})
export class DatabaseModule {}
