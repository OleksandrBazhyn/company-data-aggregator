import { Controller, Get, Param, ParseBoolPipe, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiQuery } from '@nestjs/swagger';
import { ApiCommonErrors, ApiErrors } from '../http/error.dto.js';
import { CompanyLookupDto } from './company-lookup.dto.js';
import { CompaniesService } from './companies.service.js';
import { EdrpouPipe } from './edrpou.pipe.js';

@ApiBearerAuth()
@ApiCommonErrors()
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
  @ApiOkResponse({ type: CompanyLookupDto })
  @ApiErrors({
    400: 'The code is not 8 or 10 digits, or a flag is not `true` or `false`',
    401: 'No valid access token',
    404: 'Every source but the auxiliary says there is no such company',
    502: 'No source has data, and not all say there is none',
  })
  findOne(
    @Param('edrpou', EdrpouPipe) code: string,
    @Query('refresh', new ParseBoolPipe({ optional: true })) refresh?: boolean,
    @Query('stale', new ParseBoolPipe({ optional: true })) stale?: boolean,
  ) {
    return this.companiesService.lookup(code, { refresh, stale });
  }
}
