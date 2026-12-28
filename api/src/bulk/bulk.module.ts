import { Module } from '@nestjs/common';
import { CompaniesModule } from '../companies/companies.module.js';
import { ProvidersModule } from '../providers/providers.module.js';
import { BulkController } from './bulk.controller.js';
import { BulkService } from './bulk.service.js';

@Module({
  imports: [CompaniesModule, ProvidersModule],
  controllers: [BulkController],
  providers: [BulkService],
})
export class BulkModule {}
