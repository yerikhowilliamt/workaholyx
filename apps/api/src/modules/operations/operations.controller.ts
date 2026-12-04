import { Controller, HttpCode, Param, Post } from '@nestjs/common';
import { type OperationReceipt, operationIdSchema } from '@workaholyx/contracts';
import { AppConfig } from '../../common/config/config.module';
import { PrismaService } from '../../common/database/prisma.service';
import { ApiException } from '../../common/http/exception.filter';
import { RateLimit } from '../../common/http/rate-limit';
import { ApiLogger } from '../../common/logging/logger.module';
import { CurrentUser } from '../identity/session.guard';
import type { FoundSession } from '../identity/sessions';
import { reconcileReceipt } from './receipts';

const EVENT = 'operation.reconcile';
const MESSAGE = 'Operation reconciliation';

/**
 * Reconciliation after a lost response (System Design §4.8.4): the caller's receipt of an
 * operation ID, written as a NOT_APPLIED tombstone when none exists. Needs a verified session.
 * A reconnect reconciles each pending operation, hence a per-account limit wider than a write's.
 */
@Controller('operations')
export class OperationsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly logger: ApiLogger,
  ) {}

  @Post(':operationId/reconcile')
  @HttpCode(200)
  @RateLimit({ name: 'operations.reconcile', by: 'account', limit: 120, windowSeconds: 3600 })
  async reconcile(
    @CurrentUser() session: FoundSession,
    @Param('operationId', { schema: operationIdSchema }) operationId: string,
  ): Promise<OperationReceipt> {
    const { userId } = session;
    let receipt: OperationReceipt;
    try {
      receipt = await reconcileReceipt(
        this.prisma,
        operationId,
        userId,
        Date.now(),
        this.config.values.operationIds,
      );
    } catch (error: unknown) {
      if (error instanceof ApiException) {
        this.logger.write(
          'warn',
          { event: EVENT, operationId, userId, outcome: error.code },
          MESSAGE,
        );
      }
      throw error;
    }
    this.logger.write(
      'info',
      { event: EVENT, operationId, userId, status: receipt.status },
      MESSAGE,
    );
    return receipt;
  }
}
