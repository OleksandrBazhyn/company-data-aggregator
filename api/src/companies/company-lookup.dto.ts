import {
  ApiExtraModels,
  ApiProperty,
  ApiPropertyOptional,
  getSchemaPath,
} from '@nestjs/swagger';
import type {
  CertificateStatus,
  CertificateValidity,
  ExpiryStatus,
  License,
} from '../domain/types.js';
import type { Assert, Matches } from '../http/matches.js';
import type {
  DataCategory,
  ProviderErrorClass,
  ProviderFailureReason,
  ProviderResponse,
} from '../providers/provider.interface.js';
import type { CompanyLookup, Origin } from './companies.service.js';

/** Every member of a union: a missing or an unknown one does not compile. */
export const members = <T extends string>(all: Record<T, true>) =>
  Object.keys(all) as T[];

const EXPIRY = { active: true, expiring: true, expired: true } as const;

const DAY = '`YYYY-MM-DD`, as the source gave it';

export const DATA_CATEGORIES = members<DataCategory>({
  name: true,
  licenses: true,
  certificates: true,
  certificateRequests: true,
  vat: true,
  supportPartner: true,
});

export const ERROR_CLASSES = members<ProviderErrorClass>({
  transient: true,
  blocked: true,
  bad_content: true,
  our_fault: true,
});

export const FAILURE_REASONS = members<ProviderFailureReason>({
  timeout: true,
  network: true,
  http: true,
  parse: true,
  auth: true,
});

export class VatInfoDto {
  @ApiProperty()
  isPayer: boolean;

  @ApiPropertyOptional()
  vatNumber?: string;

  @ApiPropertyOptional({ description: DAY })
  registrationDate?: string;
}

export class LicenseModuleDto {
  @ApiProperty()
  name: string;

  @ApiProperty({ description: DAY })
  expiresAt: string;
}

export class ModuleWithStatusDto extends LicenseModuleDto {
  @ApiProperty({
    enum: members<ExpiryStatus | 'unknown'>({ ...EXPIRY, unknown: true }),
  })
  status: ExpiryStatus | 'unknown';
}

export class LicenseDto {
  @ApiProperty()
  externalId: string;

  @ApiProperty({
    enum: members<License['type']>({
      LOCAL: true,
      NETWORK: true,
      OTHER: true,
    }),
  })
  type: License['type'];

  @ApiPropertyOptional()
  dealerName?: string;

  @ApiPropertyOptional({ description: DAY })
  issuedAt?: string;

  @ApiProperty({ type: [LicenseModuleDto] })
  modules: LicenseModuleDto[];
}

export class CertificateDto {
  @ApiProperty()
  serial: string;

  @ApiProperty()
  name: string;

  @ApiProperty()
  type: string;

  @ApiPropertyOptional()
  storageType?: string;

  @ApiProperty({
    enum: members<'SIGN' | 'ENCRYPT' | 'UNKNOWN'>({
      SIGN: true,
      ENCRYPT: true,
      UNKNOWN: true,
    }),
  })
  crypt: 'SIGN' | 'ENCRYPT' | 'UNKNOWN';

  @ApiPropertyOptional({ description: DAY })
  startDate?: string;

  @ApiProperty({ type: String, nullable: true, description: DAY })
  endDate: CertificateValidity['endDate'];

  @ApiProperty({
    enum: members<CertificateStatus>({
      ...EXPIRY,
      revoked: true,
      blocked: true,
      unknown: true,
    }),
  })
  status: CertificateStatus;

  @ApiPropertyOptional()
  ipn?: string;

  @ApiPropertyOptional()
  adminReg?: string;

  @ApiPropertyOptional()
  email?: string;

  @ApiPropertyOptional()
  phone?: string;

  @ApiPropertyOptional()
  address?: string;

  @ApiPropertyOptional()
  city?: string;
}

export class SourceStateDto {
  @ApiProperty({
    enum: members<ProviderResponse['status']>({
      found: true,
      not_found: true,
      unknown: true,
      failed: true,
    }),
  })
  status: ProviderResponse['status'];

  @ApiPropertyOptional({
    enum: members<Origin>({
      live: true,
      cache: true,
      stale: true,
      partial: true,
    }),
    description: 'Given for `found` and `not_found`, with `fetchedAt`',
  })
  origin?: Origin;

  @ApiPropertyOptional({
    format: 'date-time',
    description: 'When the source gave the answer',
  })
  fetchedAt?: string;

  @ApiPropertyOptional({
    type: 'array',
    items: {
      type: 'string',
      enum: DATA_CATEGORIES,
    },
    description:
      'What a `partial` answer is without. Of a source which gives only the ' +
      'support partner, `supportPartner` whenever it gave no fresh one',
  })
  unavailable?: readonly DataCategory[];

  @ApiPropertyOptional({
    enum: ERROR_CLASSES,
    description: 'Why there is no data, or why it is stale',
  })
  errorClass?: ProviderErrorClass;

  @ApiPropertyOptional({
    enum: FAILURE_REASONS,
  })
  error?: ProviderFailureReason;
}

@ApiExtraModels(SourceStateDto)
export class CompanyLookupDto {
  @ApiProperty({ description: 'The code asked about, 8 or 10 digits' })
  edrpou: string;

  @ApiProperty({ type: String, nullable: true })
  name: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: '`null` when not known, which does not mean that nobody does',
  })
  supportPartner: string | null;

  @ApiProperty({ type: VatInfoDto, nullable: true })
  vat: VatInfoDto | null;

  @ApiProperty({ type: [LicenseDto] })
  licenses: LicenseDto[];

  @ApiProperty({
    type: [ModuleWithStatusDto],
    description: 'Modules of all licenses, one per name, the latest expiry',
  })
  modules: ModuleWithStatusDto[];

  @ApiProperty({ type: [CertificateDto] })
  certificates: CertificateDto[];

  @ApiProperty({
    type: 'object',
    additionalProperties: { $ref: getSchemaPath(SourceStateDto) },
    description: 'What each source said, by its name',
  })
  sources: Record<string, SourceStateDto>;
}

export type CompanyLookupMatches = Assert<
  Matches<CompanyLookupDto, CompanyLookup>
>;
