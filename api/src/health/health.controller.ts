import { Controller, Get, Logger } from '@nestjs/common';
import {
  HealthCheck,
  HealthCheckService,
  HealthIndicatorService,
} from '@nestjs/terminus';
import { PrismaService } from '../prisma/prisma.service.js';

const DB_TIMEOUT_MS = 1000;

@Controller('health')
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  constructor(
    private readonly health: HealthCheckService,
    private readonly indicators: HealthIndicatorService,
    private readonly prisma: PrismaService,
  ) {}

  @Get()
  @HealthCheck()
  check() {
    return this.health.check([() => this.checkDatabase()]);
  }

  // Not PrismaHealthIndicator: the endpoint is public, and that indicator puts
  // the driver's error message (with the database host) into the response.
  private async checkDatabase() {
    const indicator = this.indicators.check('database');
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`No answer in ${DB_TIMEOUT_MS} ms`)),
        DB_TIMEOUT_MS,
      );
    });

    try {
      await Promise.race([this.prisma.$queryRaw`SELECT 1`, deadline]);
      return indicator.up();
    } catch (error) {
      this.logger.error('Database health check failed', error);
      return indicator.down();
    } finally {
      clearTimeout(timer);
    }
  }
}
