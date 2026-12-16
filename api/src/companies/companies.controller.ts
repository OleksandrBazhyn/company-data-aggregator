import { Controller, Get, Param } from '@nestjs/common';
import { CompaniesService } from './companies.service.js';
import { EdrpouPipe } from './edrpou.pipe.js';

@Controller('companies')
export class CompaniesController {
  constructor(private readonly companiesService: CompaniesService) {}

  @Get(':edrpou')
  findOne(@Param('edrpou', EdrpouPipe) code: string) {
    return this.companiesService.lookup(code);
  }
}
