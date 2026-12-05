import { Module } from '@nestjs/common';
import { CardAssignmentsService } from './card-assignments.service';
import { CardCommandsService } from './card-commands.service';
import { CardMetadataService } from './card-metadata.service';
import { CardReadsService } from './card-reads.service';
import { CardReorderService } from './card-reorder.service';
import { CardWorkflowService } from './card-workflow.service';
import { CardsController } from './cards.controller';

/** Card workflow (System Design §4.1): card commands and card reads. */
@Module({
  controllers: [CardsController],
  providers: [
    CardAssignmentsService,
    CardCommandsService,
    CardMetadataService,
    CardReadsService,
    CardReorderService,
    CardWorkflowService,
  ],
})
export class CardsModule {}
