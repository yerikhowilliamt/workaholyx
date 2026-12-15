import { Module } from '@nestjs/common';
import { RealtimeModule } from '../realtime/realtime.module';
import { CardAssignmentsService } from './card-assignments.service';
import { CardCommandsService } from './card-commands.service';
import { CardDeletionService } from './card-deletion.service';
import { CardHistoryService } from './card-history.service';
import { CardMetadataService } from './card-metadata.service';
import { CardReadsService } from './card-reads.service';
import { CardReorderService } from './card-reorder.service';
import { CardWorkflowService } from './card-workflow.service';
import { CardsController } from './cards.controller';

/** Card workflow (System Design §4.1): card commands and card reads. */
@Module({
  imports: [RealtimeModule],
  controllers: [CardsController],
  providers: [
    CardAssignmentsService,
    CardCommandsService,
    CardDeletionService,
    CardHistoryService,
    CardMetadataService,
    CardReadsService,
    CardReorderService,
    CardWorkflowService,
  ],
  // The discussion commands run through the same command runner and its `card.command` line.
  exports: [CardCommandsService],
})
export class CardsModule {}
