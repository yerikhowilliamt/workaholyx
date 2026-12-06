import { Module } from '@nestjs/common';
import { CardsModule } from '../cards/cards.module';
import { CommentsController } from './comments.controller';
import { CommentsService } from './comments.service';

/** Discussion and attachments (System Design §4.1): comments and their versions. */
@Module({
  imports: [CardsModule],
  controllers: [CommentsController],
  providers: [CommentsService],
})
export class DiscussionModule {}
