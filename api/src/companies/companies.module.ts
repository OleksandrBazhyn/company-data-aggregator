import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import { REPORTING_MODULES } from '../domain/support.js';
import {
  CompaniesService,
  ENRICHMENT_MAX_AGE_MS,
} from './companies.service.js';
import { ProvidersModule } from '../providers/providers.module.js';
import { CompaniesController } from './companies.controller.js';
import { MetricsModule } from '../metrics/metrics.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CompanyRecorder } from './company-recorder.js';
import { PrismaCompanyStore } from './prisma-company-store.js';

const DAY_MS = 24 * 60 * 60 * 1000;

@Module({
  providers: [
    CompaniesService,
    {
      provide: ENRICHMENT_MAX_AGE_MS,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) =>
        config.get('ENRICHMENT_MAX_AGE_DAYS', { infer: true }) * DAY_MS,
    },
    {
      provide: REPORTING_MODULES,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) =>
        config.get('REPORTING_MODULES', { infer: true }),
    },
    {
      provide: CompanyRecorder,
      inject: [PrismaService],
      useFactory: (prisma: PrismaService) =>
        new CompanyRecorder(new PrismaCompanyStore(prisma)),
    },
  ],
  imports: [ProvidersModule, MetricsModule],
  controllers: [CompaniesController],
  exports: [CompaniesService, CompanyRecorder],
})
export class CompaniesModule {}
