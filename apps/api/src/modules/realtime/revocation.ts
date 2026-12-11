import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../common/database/prisma.service';
import { ApiLogger, exceptionDetails } from '../../common/logging/logger.module';
import { RealtimeGateway } from './realtime.gateway';
import { ownRoom } from './socket-handshake';
import { reauthorizeRooms, RevocationCounter } from './subscription-access';

/**
 * Takes away what a membership change took (System Design §8.2). A command calls `revoke` from its `afterCommit`,
 * before it publishes its own signals, so by the time the answer is sent the affected account's
 * sockets in this process have left every room they may no longer read. Joining again needs a new
 * `subscribe`.
 */
@Injectable()
export class RealtimeRevocation {
  constructor(
    private readonly gateway: RealtimeGateway,
    private readonly counter: RevocationCounter,
    private readonly prisma: PrismaService,
    private readonly logger: ApiLogger,
  ) {}

  /**
   * Never throws: the change is committed and the periodic check repairs what a failure here
   * leaves, within the reauthorization interval.
   */
  async revoke(userId: string): Promise<void> {
    // Raised first, so a subscribe that is between its check and its join is caught.
    this.counter.bump(userId);
    try {
      const sockets = await this.gateway.server.local.in(ownRoom(userId)).fetchSockets();
      for (const socket of sockets) await reauthorizeRooms(this.prisma, socket);
    } catch (error) {
      this.logger.write(
        'error',
        {
          event: 'realtime.reauthorization_failed',
          source: 'revocation',
          error: exceptionDetails(error),
        },
        'Realtime revocation failed',
      );
    }
  }
}
