import { Module } from '@nestjs/common';
import { StorageModule } from '../../common/storage/storage.module';
import { RealtimeModule } from '../realtime/realtime.module';
import {
  InvitationAcceptanceController,
  InvitationsController,
  WorkspaceInvitationsController,
} from './invitations.controller';
import { InvitationsService } from './invitations.service';
import { MembershipsController, WorkspaceMembershipsController } from './memberships.controller';
import { MembershipsService } from './memberships.service';
import { OrganizationsController } from './organizations.controller';
import { OrganizationsService } from './organizations.service';

/** Organizations, memberships and invitations (System Design §4.1, organization and membership). */
@Module({
  imports: [RealtimeModule, StorageModule],
  controllers: [
    OrganizationsController,
    InvitationsController,
    WorkspaceInvitationsController,
    InvitationAcceptanceController,
    MembershipsController,
    WorkspaceMembershipsController,
  ],
  providers: [OrganizationsService, InvitationsService, MembershipsService],
})
export class OrganizationsModule {}
