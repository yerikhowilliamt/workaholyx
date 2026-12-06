import { type MiddlewareConsumer, Module, type NestModule, RequestMethod } from '@nestjs/common';
import { StorageModule } from '../../common/storage/storage.module';
import { CardsModule } from '../cards/cards.module';
import { AttachmentsController } from './attachments.controller';
import { AttachmentsService } from './attachments.service';
import { CommentsController } from './comments.controller';
import { CommentsService } from './comments.service';
import { closeUntilBodyRead, UploadAttemptsService } from './upload-attempts.service';

/**
 * Discussion and attachments (System Design §4.1): comments, their versions, file uploads and
 * their finalization.
 */
@Module({
  imports: [CardsModule, StorageModule],
  controllers: [CommentsController, AttachmentsController],
  providers: [CommentsService, UploadAttemptsService, AttachmentsService],
})
export class DiscussionModule implements NestModule {
  // Middleware runs before the guards, so their refusals carry the header too.
  configure(consumer: MiddlewareConsumer): void {
    consumer
      .apply(closeUntilBodyRead)
      .forRoutes({ path: 'cards/:cardId/upload-attempts', method: RequestMethod.POST });
  }
}
