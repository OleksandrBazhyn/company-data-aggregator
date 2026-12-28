import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBearerAuth,
  ApiBody,
  ApiNoContentResponse,
  ApiOkResponse,
} from '@nestjs/swagger';
import type { AuthUser } from '../auth/access-token.js';
import { ApiCommonErrors, ApiErrors } from '../http/error.dto.js';
import { BulkCodesPipe } from './bulk-codes.pipe.js';
import {
  BulkAcceptedDto,
  BulkJobDto,
  BulkProgressDto,
  BulkRequestDto,
} from './bulk.dto.js';
import { BulkService } from './bulk.service.js';

interface Caller {
  user?: AuthUser;
}

/** Without a user only when `AUTH_DISABLED` lets everybody through, as one. */
const ownerOf = ({ user }: Caller) => user?.id ?? '';

const NO_JOB = 'No such job of this user: never made, cancelled or expired';
const NO_TOKEN = 'No valid access token';

@ApiBearerAuth()
@ApiCommonErrors()
@Controller('bulk')
export class BulkController {
  constructor(private readonly bulk: BulkService) {}

  @Post()
  @HttpCode(202)
  @ApiBody({ type: BulkRequestDto })
  @ApiAcceptedResponse({ type: BulkAcceptedDto })
  @ApiErrors({
    400: 'The body is not JSON, the list is empty or too long, or a code is not 8 or 10 digits',
    401: NO_TOKEN,
    409: 'A bulk search of this user is still running',
    413: 'The body is too large',
    415: 'The charset or encoding of the body is not supported',
    503: 'Too many bulk searches are running, or the service is shutting down',
  })
  create(
    @Body(BulkCodesPipe) codes: string[],
    @Req() request: Caller,
  ): BulkAcceptedDto {
    return this.bulk.create(ownerOf(request), codes);
  }

  @Get()
  @ApiOkResponse({
    type: [BulkJobDto],
    description: 'The kept jobs of this user, the newest first',
  })
  @ApiErrors({ 401: NO_TOKEN })
  list(@Req() request: Caller): BulkJobDto[] {
    return this.bulk.list(ownerOf(request));
  }

  @Get(':id')
  @ApiOkResponse({ type: BulkProgressDto })
  @ApiErrors({ 401: NO_TOKEN, 404: NO_JOB })
  find(@Param('id') id: string, @Req() request: Caller): BulkProgressDto {
    return this.bulk.get(ownerOf(request), id);
  }

  @Delete(':id')
  @HttpCode(204)
  @ApiNoContentResponse({ description: 'Cancelled and forgotten' })
  @ApiErrors({ 401: NO_TOKEN, 404: NO_JOB })
  cancel(@Param('id') id: string, @Req() request: Caller): void {
    this.bulk.cancel(ownerOf(request), id);
  }
}
