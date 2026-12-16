import { Module } from '@nestjs/common';
import { CompaniesService } from './companies.service.js';
import { ProvidersModule } from '../providers/providers.module.js';
import { CompaniesController } from './companies.controller.js';

@Module({
  providers: [CompaniesService],
  imports: [ProvidersModule],
  controllers: [CompaniesController],
})
export class CompaniesModule {}
