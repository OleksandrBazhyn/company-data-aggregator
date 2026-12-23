import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type INestApplication, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LoggerModule, NativeLogger, PinoLogger } from 'nestjs-pino';
import type { DestinationStream } from 'pino';
import { type HttpLogger, type Options, pinoHttp } from 'pino-http';
import * as z from 'zod';
import type { Env } from '../config/env.js';
import { maskLine } from './mask.js';

/** Where the log goes instead of stdout; tests override it to read the log. */
export const LOG_DESTINATION = Symbol('LOG_DESTINATION');

const requestIdSchema = z.uuid();

/** Asked every few seconds by a platform or a monitor. */
const PROBE_PATH = /^\/(health(\/(live|ready))?|metrics)\/?(\?|$)/;

/**
 * Takes the id of the caller only if it is a UUID: anything else would let a
 * client write whatever it likes into the log.
 */
function requestId(req: IncomingMessage, res: ServerResponse): string {
  const sent = requestIdSchema.safeParse(req.headers['x-request-id']);
  const id = sent.success ? sent.data : randomUUID();
  res.setHeader('X-Request-Id', id);
  return id;
}

function loggerOptions(level: Env['LOG_LEVEL']): Options {
  return {
    level,
    hooks: { streamWrite: maskLine },
    genReqId: requestId,
    // So that a higher `LOG_LEVEL` still keeps the requests that failed.
    // Not `autoLogging.ignore`: that would drop the failed probes too.
    customLogLevel: (
      req: IncomingMessage,
      res: ServerResponse,
      error?: Error,
    ): 'error' | 'info' | 'silent' => {
      if (error || res.statusCode >= 500) return 'error';
      // A probe the monitor gave up on still has to leave a record.
      const probe =
        res.writableFinished &&
        res.statusCode < 400 &&
        PROBE_PATH.test(req.url ?? '');
      return probe ? 'silent' : 'info';
    },
    // Records made during a request carry its id, not the whole request.
    quietReqLogger: true,
    // Headers and bodies are not logged at all.
    serializers: {
      req: ({ method, url }: { method: string; url: string }) => ({
        method,
        url,
      }),
      res: ({ statusCode }: { statusCode: number }) => ({ statusCode }),
    },
  };
}

/** For failures that happen before the application has built its logger. */
export function createFallbackLogger(): NativeLogger {
  const params = { pinoHttp: loggerOptions('info') };
  return new NativeLogger(new PinoLogger(params), params);
}

/** The middleware that writes one record per request. */
const REQUEST_LOGGER = Symbol('REQUEST_LOGGER');

@Module({
  imports: [
    LoggerModule.forRootAsync({
      providers: [
        { provide: LOG_DESTINATION, useValue: null },
        {
          provide: REQUEST_LOGGER,
          inject: [ConfigService, LOG_DESTINATION],
          useFactory: (
            config: ConfigService<Env, true>,
            destination: DestinationStream | null,
          ) => {
            const options = loggerOptions(
              config.get('LOG_LEVEL', { infer: true }),
            );
            return destination
              ? pinoHttp(options, destination)
              : pinoHttp(options);
          },
        },
      ],
      inject: [REQUEST_LOGGER],
      // With `useExisting` the module only binds `req.log` to the request
      // context; the middleware itself is mounted by `setUpLogging`.
      useFactory: ({ logger }: HttpLogger) => ({
        pinoHttp: { logger },
        useExisting: true as const,
      }),
    }),
  ],
})
export class LoggingModule {}

/**
 * Call before `init()` and before adding routes: the request logger then runs
 * ahead of the body parser, the router and Swagger, which answer some requests
 * on their own. A module middleware would miss those.
 */
export function setUpLogging(app: INestApplication): void {
  app.useLogger(app.get(NativeLogger));
  app.flushLogs();
  app.use(app.get<HttpLogger>(REQUEST_LOGGER, { strict: false }));
}
