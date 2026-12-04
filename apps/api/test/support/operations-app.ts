// A command that exists only in the test application, to prove the receipt mechanism before the
// card commands exist (B5.1). It takes the lock chain of System Design §4.8.3 "Workflow,
// metadata, …" on a fixture card, registers its receipt as every card command will, advances
// the card's version and stores `{ cardId, version }` as the result. Mount it beside AppModule:
//
//   setupAccountsApp({ imports: [OperationsTestModule] });
//   await as(token).post(`/test-operations/cards/${cardId}/advance`).send({ operationId: uuidv7() });
//
// Body flags: `refuse` stores a REJECTED outcome with FORBIDDEN and changes nothing; `fail` throws
// after the receipt is registered, so the transaction rolls back. `note` is a payload value only.
// It checks no authority and has no rate limit: neither is what it proves.
import { Body, Controller, HttpCode, Module, Param, Post } from '@nestjs/common';
import { idParamSchema, operationIdSchema } from '@workaholyx/contracts';
import { z } from 'zod';
import { AppConfig } from '../../src/common/config/config.module';
import { PrismaService } from '../../src/common/database/prisma.service';
import { runInTransaction } from '../../src/common/database/transaction';
import { ApiException } from '../../src/common/http/exception.filter';
import { CurrentUser } from '../../src/modules/identity/session.guard';
import type { FoundSession } from '../../src/modules/identity/sessions';
import {
  answerOutcome,
  assertWithinHorizon,
  completeReceipt,
  type Outcome,
  payloadHash,
  registerReceipt,
  type ResultRef,
} from '../../src/modules/operations/receipts';

export const TEST_COMMAND_TYPE = 'test.card.advance';
export const TEST_COMMAND_FAILURE = 'The test command failed on purpose.';

export const testCommandSchema = z.strictObject({
  operationId: operationIdSchema,
  note: z.string().max(200).optional(),
  refuse: z.boolean().optional(),
  fail: z.boolean().optional(),
});
export type TestCommand = z.output<typeof testCommandSchema>;

/** The test command's path for `cardId`. */
export const testCommandPath = (cardId: string): string =>
  `/test-operations/cards/${cardId}/advance`;

interface CardScope {
  readonly boardId: string;
  readonly workspaceId: string;
  readonly organizationId: string;
}

@Controller('test-operations/cards')
class TestOperationsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
  ) {}

  @Post(':cardId/advance')
  @HttpCode(200)
  async advance(
    @CurrentUser() session: FoundSession,
    @Param('cardId', { schema: idParamSchema }) cardId: string,
    @Body({ schema: testCommandSchema }) input: TestCommand,
  ): Promise<ResultRef> {
    assertWithinHorizon(input.operationId, Date.now(), this.config.values.operationIds);
    const intent = {
      operationId: input.operationId,
      actorUserId: session.userId,
      commandType: TEST_COMMAND_TYPE,
      payloadHash: payloadHash(TEST_COMMAND_TYPE, { cardId }, input),
      targetType: 'card',
      targetId: cardId,
      cardId,
    };
    const outcome = await runInTransaction(
      this.prisma,
      async ({ tx, lockRows }): Promise<Outcome> => {
        const [scope] = await tx.$queryRaw<CardScope[]>`
          SELECT c.board_id AS "boardId", c.workspace_id AS "workspaceId",
                 w.organization_id AS "organizationId"
            FROM cards c JOIN workspaces w ON w.id = c.workspace_id
           WHERE c.id = ${cardId}::uuid`;
        if (scope === undefined) throw new ApiException('NOT_FOUND');
        await lockRows('organization', 'organizations', [scope.organizationId], 'SHARE');
        await lockRows('workspace', 'workspaces', [scope.workspaceId], 'SHARE');
        await lockRows('board', 'boards', [scope.boardId], 'UPDATE');
        await lockRows('card', 'cards', [cardId], 'UPDATE');

        const stored = await registerReceipt(tx, intent);
        if (stored !== null) return stored;
        if (input.refuse === true) {
          const refused: Outcome = { status: 'REJECTED', code: 'FORBIDDEN' };
          await completeReceipt(tx, input.operationId, refused);
          return refused;
        }
        if (input.fail === true) throw new Error(TEST_COMMAND_FAILURE);
        const [card] = await tx.$queryRaw<{ version: bigint }[]>`
          UPDATE cards SET version = version + 1 WHERE id = ${cardId}::uuid RETURNING version`;
        if (card === undefined) throw new Error('The locked card was not updated.');
        const applied: Outcome = {
          status: 'APPLIED',
          resultRef: { cardId, version: Number(card.version) },
        };
        await completeReceipt(tx, input.operationId, applied);
        return applied;
      },
      { label: TEST_COMMAND_TYPE },
    );
    return answerOutcome(outcome);
  }
}

/** The test command; never imported by AppModule. */
@Module({ controllers: [TestOperationsController] })
export class OperationsTestModule {}
