import { Controller, Get, Param, ParseBoolPipe, Query } from '@nestjs/common';
import { ApiQuery } from '@nestjs/swagger';
import { CompaniesService } from './companies.service.js';
import { EdrpouPipe } from './edrpou.pipe.js';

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
  findOne(
    @Param('edrpou', EdrpouPipe) code: string,
    @Query('refresh', new ParseBoolPipe({ optional: true })) refresh?: boolean,
  ) {
    return this.companiesService.lookup(code, { refresh });
  }
}
