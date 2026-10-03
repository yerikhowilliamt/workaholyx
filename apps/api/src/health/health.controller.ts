import { Controller, Get, Res } from '@nestjs/common';

import { Public } from '../auth/public.decorator.js';
import type { ReadinessReport } from './readiness.js';
import { ReadinessService } from './readiness.service.js';

/** The parts of the Express response used here (the API has no Express type package). */
interface HttpResponse {
  setHeader(name: string, value: string): unknown;
  status(code: number): unknown;
}

/**
 * Probe endpoints for the reverse proxy, the container healthcheck and
 * monitoring (System Design §7.4). Unauthenticated (`@Public()`) and outside the v1 API
 * contract; the bodies expose dependency states only (§8.2).
 */
@Public()
@Controller('health')
export class HealthController {
  constructor(private readonly readiness: ReadinessService) {}

  /** The process is up. Touches no dependency, so it stays 200 when PostgreSQL is down. */
  @Get('live')
  live(@Res({ passthrough: true }) response: HttpResponse): { status: 'ok' } {
    response.setHeader('cache-control', 'no-store');
    return { status: 'ok' };
  }

  /**
   * 200 when `ready` or `degraded`, 503 when a required dependency is down. The
   * body is the readiness report, not the error envelope: a monitor needs the
   * state of each dependency.
   */
  @Get('ready')
  async ready(@Res({ passthrough: true }) response: HttpResponse): Promise<ReadinessReport> {
    response.setHeader('cache-control', 'no-store');
    const report = await this.readiness.check();
    if (report.status === 'not_ready') response.status(503);
    return report;
  }
}
