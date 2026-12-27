import { applyDecorators } from '@nestjs/common';
import {
  ApiOkResponse,
  ApiProperty,
  ApiPropertyOptional,
  ApiServiceUnavailableResponse,
} from '@nestjs/swagger';
import {
  HealthCheck,
  type HealthCheckResult,
  HealthCheckStatus,
  HealthIndicatorStatus,
} from '@nestjs/terminus';

/** By the name of the check; a check may add fields of its own. */
const CHECKS = {
  type: 'object' as const,
  additionalProperties: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: Object.values(HealthIndicatorStatus) },
    },
    required: ['status'],
    additionalProperties: true,
  },
};

export class HealthReportDto implements HealthCheckResult {
  @ApiProperty({ enum: Object.values(HealthCheckStatus) })
  status: HealthCheckResult['status'];

  @ApiPropertyOptional({ ...CHECKS, description: 'The checks which passed' })
  info?: HealthCheckResult['info'];

  @ApiPropertyOptional({ ...CHECKS, description: 'The checks which failed' })
  error?: HealthCheckResult['error'];

  @ApiProperty({ ...CHECKS, description: 'Every check' })
  details: HealthCheckResult['details'];
}

/**
 * `@HealthCheck()` with the documentation written out: its own one finds Swagger
 * with `require`, which fails in silence under some loaders.
 */
export const HealthRoute = () =>
  applyDecorators(
    HealthCheck({ swaggerDocumentation: false }),
    ApiOkResponse({ type: HealthReportDto }),
    ApiServiceUnavailableResponse({
      type: HealthReportDto,
      description: 'A check failed, or the service is shutting down',
    }),
  );
