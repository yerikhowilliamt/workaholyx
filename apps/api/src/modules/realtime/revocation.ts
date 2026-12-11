import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../common/database/prisma.service';
import { ApiLogger, exceptionDetails } from '../../common/logging/logger.module';
import { RealtimeGateway } from './realtime.gateway';
import { RedisLink } from './redis-adapter';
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
    private readonly redis: RedisLink,
  ) {
    // A change committed through another process reaches this one as a message, and this
    // process rechecks its own sockets the same way.
    gateway.onRevokeFromOtherProcess((userId) => {
      void this.revokeHere(userId);
    });
  }

  /**
   * Rechecks the account's sockets in this process and tells the other processes to do the same.
   * Never throws: the change is committed and the periodic check repairs what a failure here
   * leaves, within the reauthorization interval, also when Redis loses the message.
   */
  async revoke(userId: string): Promise<void> {
    if (this.redis.configured) {
      try {
        this.gateway.server.serverSideEmit('revoke', userId);
      } catch (error) {
        this.logFailure(error);
      }
    }
    await this.revokeHere(userId);
  }

  /** The sockets of this process only. */
  private async revokeHere(userId: string): Promise<void> {
    // Raised first, so a subscribe that is between its check and its join is caught.
    this.counter.bump(userId);
    try {
      const { sockets, adapter } = this.gateway.server.sockets;
      // The live local sockets of the account, never a `RemoteSocket`, whose rooms are a copy.
      const ids = adapter.rooms.get(ownRoom(userId)) ?? [];
      for (const id of [...ids]) {
        const socket = sockets.get(id);
        if (socket !== undefined) await reauthorizeRooms(this.prisma, socket);
      }
    } catch (error) {
      this.logFailure(error);
    }
  }

  private logFailure(error: unknown): void {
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
