import { applyDecorators } from '@nestjs/common';
import { ApiProperty, ApiResponse } from '@nestjs/swagger';

/** The body of every response with an error. */
export class ErrorDto {
  @ApiProperty()
  statusCode: number;

  @ApiProperty({ description: 'The reason phrase of the status' })
  error: string;

  @ApiProperty({ description: 'For a person to read, not to be parsed' })
  message: string;

  @ApiProperty({ description: 'The `X-Request-Id` of the response and logs' })
  requestId: string;
}

/** Documents the errors of a route: what each status of it means. */
export function ApiErrors(meanings: Record<number, string>) {
  return applyDecorators(
    ...Object.entries(meanings).map(([status, description]) =>
      ApiResponse({
        status: Number(status),
        description,
        type: ErrorDto,
        ...(Number(status) === 429 && {
          headers: {
            'Retry-After': {
              description: 'Seconds to wait',
              schema: { type: 'integer' },
            },
          },
        }),
      }),
    ),
  );
}

/** What any route can answer with, apart from the health checks. */
export const ApiCommonErrors = () =>
  ApiErrors({
    429: 'Over the limit of requests of a client',
    500: 'A fault of the service',
  });
