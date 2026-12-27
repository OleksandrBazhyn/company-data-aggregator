import { STATUS_CODES } from 'node:http';
import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import type { ErrorDto } from './error.dto.js';

/** What a failed health check answers, a body of its own. */
const isHealthReport = (body: unknown): body is object =>
  typeof body === 'object' &&
  body !== null &&
  'status' in body &&
  'details' in body;

/** Gives every error the body of `ErrorDto`. */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  // The context of the filter of Nest, which this one stands in for.
  private readonly logger = new Logger('ExceptionsHandler');

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();

    let statusCode = HttpStatus.INTERNAL_SERVER_ERROR;
    // The text of an unknown error may hold anything: it goes to the log only.
    let message = 'Internal server error';
    let body: object | undefined;

    if (exception instanceof HttpException) {
      statusCode = exception.getStatus();
      const given = exception.getResponse();
      if (isHealthReport(given)) body = given;
      message =
        typeof given === 'string'
          ? given
          : ((given as { message?: string }).message ?? exception.message);
    } else {
      this.logger.error(exception);
    }

    if (response.headersSent) {
      response.end();
      return;
    }
    const error: ErrorDto = {
      statusCode,
      error: STATUS_CODES[statusCode] ?? 'Error',
      message,
      // A string: see `genReqId` of the logger.
      requestId: request.id as string,
    };
    // A route may have set its own type before it failed, as `/metrics` does.
    response
      .status(statusCode)
      .type('json')
      .json(body ?? error);
  }
}
