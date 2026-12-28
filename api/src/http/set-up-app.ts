import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  DocumentBuilder,
  type OpenAPIObject,
  SwaggerModule,
} from '@nestjs/swagger';
import type { Request } from 'express';
import helmet from 'helmet';
import type { Env } from '../config/env.js';
import { setUpLogging } from '../logging/logging.module.js';
import { setUpMetrics } from '../metrics/metrics.module.js';
import { ErrorFilter } from './error.filter.js';

// One segment of a path, so that the header cannot name another host.
const PREFIX = /^\/[\w-]+$/;

/** "Try it out" has to call through the proxy which serves the page. */
function behindProxy<T>(request: T, _: unknown, document: OpenAPIObject) {
  const prefix = (request as Request).headers['x-forwarded-prefix'];
  return typeof prefix === 'string' && PREFIX.test(prefix)
    ? { ...document, servers: [{ url: prefix }] }
    : document;
}

/**
 * Everything the application needs around its modules; the tests call it too.
 * Call before `init()`.
 */
export function setUpApp(app: NestExpressApplication): void {
  setUpLogging(app);
  setUpMetrics(app);
  app.useGlobalFilters(new ErrorFilter());
  const config = app.get<ConfigService<Env, true>>(ConfigService);
  const production = config.get('NODE_ENV', { infer: true }) === 'production';

  const trusted = config.get('TRUST_PROXY', { infer: true });
  if (trusted !== undefined) app.set('trust proxy', trusted);

  app.use(
    helmet({
      // Out of production the docs may be opened over plain HTTP by an address
      // of the local network, where the upgrade would break their assets.
      contentSecurityPolicy: production
        ? true
        : { directives: { upgradeInsecureRequests: null } },
    }),
  );

  const origins = config.get('CORS_ORIGINS', { infer: true });
  if (origins.length > 0) {
    app.enableCors({
      origin: origins,
      exposedHeaders: ['Retry-After', 'X-Request-Id'],
    });
  }

  // Swagger answers ahead of the guards, so in production only a demo, which
  // has nothing but made-up data, shows it.
  if (!production || config.get('AUTH_DEMO_LOGIN', { infer: true })) {
    const options = new DocumentBuilder()
      .setTitle('Company Data Aggregator')
      .setVersion('0.1.0')
      .addBearerAuth()
      .build();

    SwaggerModule.setup(
      'docs',
      app,
      () => SwaggerModule.createDocument(app, options),
      { patchDocumentOnRequest: behindProxy },
    );
  }
}
