import { Controller, Get, Logger } from '@nestjs/common';
import { HealthCheckService, HealthIndicatorService } from '@nestjs/terminus';
import { Public } from '../auth/public.decorator.js';
import { SkipRateLimit } from '../auth/skip-rate-limit.decorator.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { HealthRoute } from './health-report.dto.js';

/** A sleeping database needs several seconds to wake up (D-19). */
const DB_TIMEOUT_MS = 5000;

/** A probe must not keep a sleeping database awake more than needed (D-19). */
export const DB_CHECK_INTERVAL_MS = 30_000;

@Public()
// Probes share an address with whoever else is behind the proxy.
@SkipRateLimit()
@Controller('health')
export class HealthController {
  private readonly logger = new Logger(HealthController.name);
  private lastCheck?: { startedAt: number; up: Promise<boolean> };

  constructor(
    private readonly health: HealthCheckService,
    private readonly indicators: HealthIndicatorService,
    private readonly prisma: PrismaService,
  ) {}

  /** Without dependencies: answers as long as the process does. */
  @Get('live')
  @HealthRoute()
  live() {
    return this.health.check([]);
  }

  // `/health` is the older name of `/health/ready`.
  @Get(['', 'ready'])
  @HealthRoute()
  ready() {
    return this.health.check([() => this.checkDatabase()]);
  }

  private async checkDatabase() {
    const indicator = this.indicators.check('database');
    return (await this.isDatabaseUp()) ? indicator.up() : indicator.down();
  }

  /** The last result while it is recent; a check still running is shared. */
  private isDatabaseUp(): Promise<boolean> {
    const now = performance.now();
    if (
      !this.lastCheck ||
      now - this.lastCheck.startedAt >= DB_CHECK_INTERVAL_MS
    ) {
      this.lastCheck = { startedAt: now, up: this.queryDatabase() };
    }
    return this.lastCheck.up;
  }

  // Not PrismaHealthIndicator: the endpoint is public, and that indicator puts
  // the driver's error message (with the database host) into the response.
  private async queryDatabase(): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`No answer in ${DB_TIMEOUT_MS} ms`)),
        DB_TIMEOUT_MS,
      );
    });

    try {
      await Promise.race([this.prisma.$queryRaw`SELECT 1`, deadline]);
      return true;
    } catch (error) {
      this.logger.error('Database health check failed', error);
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}
