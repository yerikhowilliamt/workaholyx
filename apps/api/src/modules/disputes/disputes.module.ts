import { Module } from '@nestjs/common';
import { CardsModule } from '../cards/cards.module';
import { CasesController } from './cases.controller';
import { CasesService } from './cases.service';
import { DisputesController } from './disputes.controller';
import { ManualDisputesService } from './manual-disputes.service';
import { ResolutionService } from './resolution.service';

/** Disputes (System Design §4.1): manual disputes and the case's handler, which run through the card command runner. */
@Module({
  imports: [CardsModule],
  controllers: [DisputesController, CasesController],
  providers: [ManualDisputesService, CasesService, ResolutionService],
})
export class DisputesModule {}
