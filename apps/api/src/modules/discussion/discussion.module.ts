import { Module } from '@nestjs/common';
import { StorageModule } from '../../common/storage/storage.module';
import { CardsModule } from '../cards/cards.module';
import { AttachmentsController } from './attachments.controller';
import { CommentsController } from './comments.controller';
import { CommentsService } from './comments.service';
import { UploadAttemptsService } from './upload-attempts.service';

/** Discussion and attachments (System Design §4.1): comments, their versions and file uploads. */
@Module({
  imports: [CardsModule, StorageModule],
  controllers: [CommentsController, AttachmentsController],
  providers: [CommentsService, UploadAttemptsService],
})
export class DiscussionModule {}
