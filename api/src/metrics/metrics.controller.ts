import { Controller, Get, Header, UseGuards } from '@nestjs/common';
import { Registry } from 'prom-client';
import { MetricsTokenGuard } from '../auth/metrics-token.guard.js';
import { Public } from '../auth/public.decorator.js';
import { RateLimitBucket } from '../auth/rate-limit-bucket.decorator.js';
import { MetricsService } from './metrics.service.js';

// Not for an access token, but not open either.
@Public()
// A flood of requests from the same address must not blind the monitoring.
@RateLimitBucket('metrics')
@UseGuards(MetricsTokenGuard)
@Controller('metrics')
export class MetricsController {
  constructor(private readonly metrics: MetricsService) {}

  @Get()
  @Header('Content-Type', Registry.PROMETHEUS_CONTENT_TYPE)
  scrape(): Promise<string> {
    return this.metrics.registry.metrics();
  }
}
