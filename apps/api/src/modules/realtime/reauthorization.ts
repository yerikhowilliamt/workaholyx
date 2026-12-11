import { Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { AppConfig } from '../../common/config/config.module';
import { PrismaService } from '../../common/database/prisma.service';
import { ApiLogger, exceptionDetails } from '../../common/logging/logger.module';
import { readSessionToken } from '../identity/session.guard';
import { findSession } from '../identity/sessions';
import { RealtimeGateway } from './realtime.gateway';
import { userIdOf } from './socket-handshake';
import { reauthorizeRooms, RevocationCounter } from './subscription-access';

/**
 * The periodic check of every socket (System Design §6.2, §8.2). It is the safety net under
 * the immediate revocation: a revocation lost to a failure, a membership changed by another
 * process, and a session ended by logout, a password change or expiry (which send no event) are
 * all found within `realtimeReauthorizationIntervalSeconds`.
 *
 * A socket whose session is gone or whose email is no longer verified is disconnected; the client
 * reconnects and the handshake answers `UNAUTHENTICATED`. Any other socket has each of its rooms
 * checked again. The session is only read, never touched: an open socket is not activity.
 */
@Injectable()
export class RealtimeReauthorization implements OnApplicationBootstrap, OnModuleDestroy {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(
    private readonly gateway: RealtimeGateway,
    private readonly counter: RevocationCounter,
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly logger: ApiLogger,
  ) {}

  onApplicationBootstrap(): void {
    this.schedule();
  }

  /** Stops the timer and waits for the pass that is running, so nothing queries a closed pool. */
  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }

  /** The next pass starts one interval after the last one ended, so passes never overlap. */
  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.running = this.sweep().finally(() => {
        this.schedule();
      });
    }, this.config.values.realtimeReauthorizationIntervalSeconds * 1000);
    this.timer.unref();
  }

  /** One pass over the sockets of this process. Never throws. */
  async sweep(): Promise<void> {
    const sockets = [...this.gateway.server.sockets.sockets.values()];
    this.counter.prune(new Set(sockets.map((socket) => userIdOf(socket))));
    for (const socket of sockets) {
      if (this.stopped) return;
      try {
        const token = readSessionToken(socket.request.headers.cookie);
        const session = token === null ? null : await findSession(this.prisma, this.config, token);
        if (session?.emailVerified !== true) {
          socket.disconnect(true);
          continue;
        }
        await reauthorizeRooms(this.prisma, socket);
      } catch (error) {
        this.logger.write(
          'error',
          {
            event: 'realtime.reauthorization_failed',
            source: 'sweep',
            error: exceptionDetails(error),
          },
          'Realtime reauthorization failed',
        );
      }
    }
  }
}
