import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuthModule } from './auth/auth.module.js';
import { SignInModule } from './auth/sign-in.module.js';
import { BulkModule } from './bulk/bulk.module.js';
import { parseEnv } from './config/env.js';
import { LoggingModule } from './logging/logging.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { CompaniesModule } from './companies/companies.module.js';
import { HealthModule } from './health/health.module.js';
import { MetricsModule } from './metrics/metrics.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      // Fails fast on startup; zod error lists variable names only, never values.
      validate: (raw) => parseEnv(raw as Record<string, string | undefined>),
    }),
    LoggingModule,
    AuthModule,
    PrismaModule,
    SignInModule,
    CompaniesModule,
    BulkModule,
    HealthModule,
    MetricsModule,
  ],
})
export class AppModule {}
