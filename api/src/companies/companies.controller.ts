import { Controller, Get, Param, ParseBoolPipe, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { CompaniesService } from './companies.service.js';
import { EdrpouPipe } from './edrpou.pipe.js';

@ApiBearerAuth()
@Controller('companies')
export class CompaniesController {
  constructor(private readonly companiesService: CompaniesService) {}

  @Get(':edrpou')
  @ApiQuery({
    name: 'refresh',
    required: false,
    type: Boolean,
    description: 'Ask the sources again instead of answering from the cache',
  })
  @ApiQuery({
    name: 'stale',
    required: false,
    type: Boolean,
    description:
      'Set to false to take no data older than the cache: a source that ' +
      'would give such data is reported as failed. True by default',
  })
  findOne(
    @Param('edrpou', EdrpouPipe) code: string,
    @Query('refresh', new ParseBoolPipe({ optional: true })) refresh?: boolean,
    @Query('stale', new ParseBoolPipe({ optional: true })) stale?: boolean,
  ) {
    return this.companiesService.lookup(code, { refresh, stale });
  }
}
