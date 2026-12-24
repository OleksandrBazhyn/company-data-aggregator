import {
  Injectable,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaClient } from '../generated/prisma/client.js';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import { WatchedPrismaPg } from './watched-adapter.js';

/**
 * The client gives up on a silent query. No `statement_timeout`: it is a startup
 * parameter, which a pooler such as the one of Neon may reject (D-19).
 */
export const QUERY_TIMEOUT_MS = 10_000;

export function poolConfig(connectionString: string) {
  return {
    connectionString,
    // pg waits forever by default, which would hang the caller instead of failing.
    connectionTimeoutMillis: 5000,
    query_timeout: QUERY_TIMEOUT_MS,
  };
}

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnApplicationShutdown
{
  private readonly adapter: WatchedPrismaPg;

  constructor(configService: ConfigService<Env, true>) {
    const adapter = new WatchedPrismaPg(
      poolConfig(configService.get('DATABASE_URL', { infer: true })),
    );
    super({ adapter });
    this.adapter = adapter;
  }

  get lastOperationFailed(): boolean {
    return this.adapter.lastOperationFailed;
  }

  /** The cheapest way to learn whether the database answers. */
  async ping(): Promise<void> {
    await this.$queryRaw`SELECT 1`;
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
    // With a driver adapter `$connect()` does not reach the database, a query does.
    await this.$executeRaw`SELECT 1`;
  }

  // Not on destroy: Nest closes the HTTP server later, and requests still write.
  async onApplicationShutdown(): Promise<void> {
    await this.$disconnect();
  }
}
