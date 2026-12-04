import { Module } from '@nestjs/common';
import { OperationsController } from './operations.controller';

/** Operations (System Design §4.1): reconciliation of operation receipts. */
@Module({ controllers: [OperationsController] })
export class OperationsModule {}
