import { Module } from '@nestjs/common';
import { CardCommandsService } from './card-commands.service';
import { CardReadsService } from './card-reads.service';
import { CardWorkflowService } from './card-workflow.service';
import { CardsController } from './cards.controller';

/** Card workflow (System Design §4.1): card commands and card reads. */
@Module({
  controllers: [CardsController],
  providers: [CardCommandsService, CardReadsService, CardWorkflowService],
})
export class CardsModule {}
