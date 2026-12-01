import { Module } from '@nestjs/common';
import { InvitationAcceptanceController, InvitationsController } from './invitations.controller';
import { InvitationsService } from './invitations.service';
import { OrganizationsController } from './organizations.controller';
import { OrganizationsService } from './organizations.service';

/** Organizations, memberships and invitations (System Design §4.1, organization and membership). */
@Module({
  controllers: [OrganizationsController, InvitationsController, InvitationAcceptanceController],
  providers: [OrganizationsService, InvitationsService],
})
export class OrganizationsModule {}
