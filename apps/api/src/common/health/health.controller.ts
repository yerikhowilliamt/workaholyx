import { Controller, Get, Res } from '@nestjs/common';
import { Public } from '../http/route-access';
import { ApiLogger } from '../logging/logger.module';
import { HealthService } from './health.service';

/** The part of the Express response the probes use. */
interface ProbeResponse {
  set(name: string, value: string): ProbeResponse;
  status(code: number): ProbeResponse;
  json(body: unknown): unknown;
}

/**
 * Infrastructure probes. They write their own JSON body, so they do not use the response
 * envelope: with an injected response and no passthrough, Nest sends nothing from the return
 * value, and the global envelope interceptor's output is discarded.
 */
@Public()
@Controller('health')
export class HealthController {
  constructor(
    private readonly health: HealthService,
    private readonly logger: ApiLogger,
  ) {}

  /** The process answers. This calls no dependency and never reports failure. */
  @Get('live')
  live(@Res() res: ProbeResponse): void {
    res.set('Cache-Control', 'no-store').status(200).json({ status: 'up' });
  }

  /** 200 when ready or degraded (boards work), 503 when the database is down. */
  @Get('ready')
  async ready(@Res() res: ProbeResponse): Promise<void> {
    const report = await this.health.readiness();
    for (const [dependency, check] of Object.entries(report.checks)) {
      if (check.status === 'down') {
        this.logger.write(
          'warn',
          { event: 'health.dependency_down', dependency, reason: check.reason },
          'Health dependency is down',
        );
      }
    }
    res
      .set('Cache-Control', 'no-store')
      .status(report.status === 'unavailable' ? 503 : 200)
      .json(report);
  }
}
