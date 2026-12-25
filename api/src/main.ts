import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { AppModule } from './app.module.js';
import type { Env } from './config/env.js';
import {
  createFallbackLogger,
  setUpLogging,
} from './logging/logging.module.js';
import { setUpMetrics } from './metrics/metrics.module.js';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

async function bootstrap() {
  // Startup records wait in the buffer until the application logger exists.
  const app = await NestFactory.create(AppModule, {
    bufferLogs: true,
    // Both keep a failed start from printing the buffer as plain, unmasked text.
    autoFlushLogs: false,
    abortOnError: false,
  });
  setUpLogging(app);
  setUpMetrics(app);
  const config = app.get<ConfigService<Env, true>>(ConfigService);
  app.enableShutdownHooks();

  // Swagger answers ahead of the guards, so in production it is not there.
  if (config.get('NODE_ENV', { infer: true }) !== 'production') {
    const options = new DocumentBuilder()
      .setTitle('Company Data Aggregator')
      .setVersion('0.1.0')
      .addBearerAuth()
      .build();

    SwaggerModule.setup('docs', app, () =>
      SwaggerModule.createDocument(app, options),
    );
  }

  await app.listen(config.get('PORT', { infer: true }));
}
// Node would print the error as it is; this also covers a rejected `bootstrap`.
process.on('uncaughtException', (error) => {
  // The buffer still holds records only if the start itself failed.
  Logger.overrideLogger(createFallbackLogger());
  Logger.flush();
  new Logger('Process').fatal(error);
  process.exit(1);
});
void bootstrap();
