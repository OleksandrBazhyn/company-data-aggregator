import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { AppModule } from './app.module.js';
import type { Env } from './config/env.js';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { setUpApp } from './http/set-up-app.js';
import { createFallbackLogger } from './logging/logging.module.js';

async function bootstrap() {
  // Startup records wait in the buffer until the application logger exists.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: true,
    // Both keep a failed start from printing the buffer as plain, unmasked text.
    autoFlushLogs: false,
    abortOnError: false,
  });
  setUpApp(app);
  const config = app.get<ConfigService<Env, true>>(ConfigService);
  app.enableShutdownHooks();

  const port = config.get('PORT', { infer: true });
  await app.listen(port);
  new Logger('Bootstrap').log(`Listening on port ${port}`);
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
