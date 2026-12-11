import { Module } from '@nestjs/common';
import { RealtimeGateway } from './realtime.gateway';

/**
 * The realtime module (System Design §4.1, ADR-0006). On shutdown Nest runs the hooks of a global
 * module such as DatabaseModule last, so the sockets this module closes are gone before the
 * database pool closes (System Design §6.1); the shutdown e2e test checks that order.
 */
@Module({
  providers: [RealtimeGateway],
  exports: [RealtimeGateway],
})
export class RealtimeModule {}
