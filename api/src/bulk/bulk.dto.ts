import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  DATA_CATEGORIES,
  ERROR_CLASSES,
  FAILURE_REASONS,
  members,
  ModuleWithStatusDto,
  SourceStateDto,
} from '../companies/company-lookup.dto.js';
import type { Assert, Matches } from '../http/matches.js';
import { DEMO_MAX_BULK_CODES, MAX_BULK_CODES } from './bulk-codes.pipe.js';
import type {
  BulkJob,
  BulkProblem,
  BulkProgress,
  BulkResult,
  BulkService,
  BulkSummary,
} from './bulk.service.js';

export class BulkRequestDto {
  @ApiProperty({
    type: [String],
    minItems: 1,
    maxItems: MAX_BULK_CODES,
    description: `Codes of 8 or 10 digits, at most ${DEMO_MAX_BULK_CODES} in a demo; duplicates are looked up once`,
  })
  codes: string[];
}

export class BulkAcceptedDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ type: 'integer', description: 'Codes without duplicates' })
  total: number;
}

const COUNT = { type: 'integer' } as const;

export class CertificateCountsDto {
  @ApiProperty(COUNT)
  active: number;

  @ApiProperty(COUNT)
  expiring: number;

  @ApiProperty(COUNT)
  expired: number;

  @ApiProperty(COUNT)
  revoked: number;

  @ApiProperty(COUNT)
  blocked: number;

  @ApiProperty(COUNT)
  unknown: number;
}

export class BulkSummaryDto {
  @ApiProperty({ type: String, nullable: true })
  name: string | null;

  @ApiProperty({ type: Boolean, nullable: true })
  vatPayer: boolean | null;

  @ApiProperty({ type: CertificateCountsDto })
  certificates: CertificateCountsDto;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The nearest end of an `active` or `expiring` certificate',
  })
  nearestExpiry: string | null;

  @ApiProperty({ type: [ModuleWithStatusDto] })
  modules: ModuleWithStatusDto[];

  @ApiProperty({ type: [String], description: 'Of all licenses, each once' })
  dealers: string[];

  @ApiProperty({ type: String, nullable: true, description: '`null`: unknown' })
  supportPartner: string | null;
}

export class BulkProblemDto implements Pick<
  SourceStateDto,
  'errorClass' | 'error' | 'unavailable'
> {
  @ApiPropertyOptional({ description: 'Absent for a fault of this service' })
  source?: string;

  @ApiProperty({
    enum: members<BulkProblem['problem']>({
      stale: true,
      partial: true,
      unknown: true,
      failed: true,
      internal: true,
    }),
  })
  problem: BulkProblem['problem'];

  @ApiPropertyOptional({ enum: ERROR_CLASSES })
  errorClass?: SourceStateDto['errorClass'];

  @ApiPropertyOptional({ enum: FAILURE_REASONS })
  error?: SourceStateDto['error'];

  @ApiPropertyOptional({
    type: 'array',
    items: { type: 'string', enum: DATA_CATEGORIES },
    description: 'What a `partial` answer is without',
  })
  unavailable?: SourceStateDto['unavailable'];
}

export class BulkResultDto {
  @ApiProperty()
  code: string;

  @ApiProperty({
    enum: members<BulkResult['outcome']>({
      ok: true,
      not_found: true,
      failed: true,
    }),
    description:
      '`failed` also when a source which is not auxiliary gave old or ' +
      'incomplete data',
  })
  outcome: BulkResult['outcome'];

  @ApiPropertyOptional({ type: BulkSummaryDto, description: 'When `ok`' })
  summary?: BulkSummaryDto;

  @ApiPropertyOptional({
    type: [BulkProblemDto],
    description:
      'When `failed`. When `ok`: auxiliary sources at fault, so the contacts ' +
      'of certificates or the support partner may be missing or old',
  })
  problems?: BulkProblemDto[];
}

export class BulkJobDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ type: 'integer' })
  total: number;

  @ApiProperty({ type: 'integer', description: 'Codes looked up so far' })
  done: number;

  @ApiProperty({
    enum: members<BulkJob['state']>({ running: true, finished: true }),
  })
  state: BulkJob['state'];
}

export class BulkProgressDto extends BulkJobDto {
  @ApiProperty({
    type: [BulkResultDto],
    description: 'One per code looked up, in the order of the request',
  })
  results: BulkResultDto[];
}

export type BulkSummaryMatches = Assert<Matches<BulkSummaryDto, BulkSummary>>;
export type BulkJobMatches = Assert<Matches<BulkJobDto, BulkJob>>;
export type BulkProgressMatches = Assert<
  Matches<BulkProgressDto, BulkProgress>
>;
export type BulkAcceptedMatches = Assert<
  Matches<BulkAcceptedDto, ReturnType<BulkService['create']>>
>;
