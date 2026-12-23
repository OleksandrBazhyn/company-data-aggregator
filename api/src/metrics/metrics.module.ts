import { type INestApplication, Module } from '@nestjs/common';
import { MetricsController } from './metrics.controller.js';
import { MetricsService } from './metrics.service.js';

@Module({
  providers: [MetricsService],
  controllers: [MetricsController],
  exports: [MetricsService],
})
export class MetricsModule {}

/**
 * Call before `init()`, like `setUpLogging`: a module middleware would miss the
 * requests that the body parser rejects.
 */
export function setUpMetrics(app: INestApplication): void {
  app.use(app.get(MetricsService, { strict: false }).countRequest);
}
