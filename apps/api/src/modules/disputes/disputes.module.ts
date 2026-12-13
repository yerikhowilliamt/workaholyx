import { Module } from '@nestjs/common';
import { CardsModule } from '../cards/cards.module';
import { DisputesController } from './disputes.controller';
import { ManualDisputesService } from './manual-disputes.service';

/** Disputes (System Design §4.1): manual disputes, which run through the card command runner. */
@Module({
  imports: [CardsModule],
  controllers: [DisputesController],
  providers: [ManualDisputesService],
})
export class DisputesModule {}
