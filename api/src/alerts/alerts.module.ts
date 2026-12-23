import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { PrismaSourceStateStore } from './prisma-source-state-store.js';
import { ServiceStart } from './service-start.js';
import { SourceStateService } from './source-state.service.js';

@Module({
  providers: [
    {
      provide: SourceStateService,
      inject: [ConfigService, PrismaService],
      useFactory: (config: ConfigService<Env, true>, prisma: PrismaService) =>
        new SourceStateService(new PrismaSourceStateStore(prisma), {
          recoverySuccesses: config.get('RECOVERY_SUCCESSES', { infer: true }),
          recoveryQuietMs:
            config.get('RECOVERY_QUIET_SEC', { infer: true }) * 1000,
          degradedPartials: config.get('DEGRADED_PARTIALS', { infer: true }),
        }),
    },
    {
      provide: ServiceStart,
      inject: [PrismaService],
      useFactory: (prisma: PrismaService) => new ServiceStart(prisma),
    },
  ],
  exports: [SourceStateService],
})
export class AlertsModule {}
