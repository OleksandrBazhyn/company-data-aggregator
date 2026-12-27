import { Module } from '@nestjs/common';
import { CompaniesService } from './companies.service.js';
import { ProvidersModule } from '../providers/providers.module.js';
import { CompaniesController } from './companies.controller.js';
import { MetricsModule } from '../metrics/metrics.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CompanyRecorder } from './company-recorder.js';
import { PrismaCompanyStore } from './prisma-company-store.js';

@Module({
  providers: [
    CompaniesService,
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
