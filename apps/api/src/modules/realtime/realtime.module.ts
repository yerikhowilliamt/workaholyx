import { Module } from '@nestjs/common';
import { RealtimeGateway } from './realtime.gateway';
import { RealtimePublisher } from './realtime-publisher';
import { RedisLinkModule } from './redis-adapter';
import { RealtimeReauthorization } from './reauthorization';
import { RealtimeRevocation } from './revocation';
import { RevocationCounter } from './subscription-access';

/**
 * The realtime module (System Design §4.1, ADR-0006). On shutdown Nest runs the hooks of a global
 * module such as DatabaseModule last, so the sockets this module closes are gone before the
 * database pool closes (System Design §6.1); the shutdown e2e test checks that order.
 */
@Module({
  imports: [RedisLinkModule],
  providers: [
    RealtimeGateway,
    RealtimePublisher,
    RevocationCounter,
    RealtimeRevocation,
    RealtimeReauthorization,
  ],
  exports: [RealtimeGateway, RealtimePublisher, RealtimeRevocation],
})
export class RealtimeModule {}
