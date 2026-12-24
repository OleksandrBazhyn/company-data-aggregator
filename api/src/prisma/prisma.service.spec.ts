import { jest } from '@jest/globals';
import { Global, Injectable, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { PrismaModule } from './prisma.module.js';
import type { Env } from '../config/env.js';
import {
  poolConfig,
  PrismaService,
  QUERY_TIMEOUT_MS,
} from './prisma.service.js';

// Port 1 is never a Postgres server, so these unit tests need no database.
const UNREACHABLE_URL = 'postgresql://user:hunter2@127.0.0.1:1/db';

const get = jest.fn((_key: string) => UNREACHABLE_URL);
const createService = () =>
  new PrismaService({ get } as unknown as ConfigService<Env, true>);

describe('PrismaService', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    get.mockClear();
  });

  it('takes the connection string from ConfigService', () => {
    createService();

    expect(get.mock.calls[0]?.[0]).toBe('DATABASE_URL');
  });

  it('hands the query timeout down to the pg client', async () => {
    const adapter = await new PrismaPg(poolConfig(UNREACHABLE_URL)).connect();
    const pool = adapter.underlyingDriver();
    // Built as the pool builds it, but never connected.
    const client = new pool.Client(pool.options) as unknown as {
      connectionParameters: Record<string, unknown>;
    };

    expect(client.connectionParameters).toMatchObject({
      query_timeout: QUERY_TIMEOUT_MS,
      // A pooler may refuse the connection because of it.
      statement_timeout: false,
    });
    await adapter.dispose();
  });

  it('fails on init when the database is unreachable', async () => {
    const service = createService();

    await expect(service.onModuleInit()).rejects.toThrow();
    await service.$disconnect();
  });

  it('does not leak the password in the connection error', async () => {
    const service = createService();

    const error = await service.onModuleInit().then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(error).toBeDefined();
    expect(String(error)).not.toContain('hunter2');
    await service.$disconnect();
  });

  // The heartbeat goes by it, instead of asking the database itself (D-19).
  it('knows whether the last operation failed', async () => {
    const service = createService();
    expect(service.lastOperationFailed).toBe(false);

    await expect(service.$queryRaw`SELECT 1`).rejects.toThrow();
    expect(service.lastOperationFailed).toBe(true);

    jest
      .spyOn(pg.Pool.prototype, 'query')
      .mockImplementation(() =>
        Promise.resolve({ fields: [], rows: [], rowCount: 0 }),
      );
    await service.ping();
    expect(service.lastOperationFailed).toBe(false);

    await service.$disconnect();
  });

  it('counts a transaction which cannot begin as a failed operation', async () => {
    const service = createService();

    await expect(
      service.$transaction((tx) => tx.$queryRaw`SELECT 1`),
    ).rejects.toThrow();

    expect(service.lastOperationFailed).toBe(true);
    await service.$disconnect();
  });

  // Writes are still made while the server closes, which is after the destroy.
  it('disconnects on shutdown, once the server is closed', async () => {
    const service = createService();
    const disconnect = jest.spyOn(service, '$disconnect').mockResolvedValue();

    await service.onApplicationShutdown();

    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});

describe('PrismaModule', () => {
  @Global()
  @Module({
    providers: [{ provide: ConfigService, useValue: { get } }],
    exports: [ConfigService],
  })
  class FakeConfigModule {}

  @Injectable()
  class Consumer {
    constructor(readonly prisma: PrismaService) {}
  }

  // Deliberately does not import PrismaModule: it must be global.
  @Module({ providers: [Consumer] })
  class FeatureModule {}

  it('makes PrismaService injectable in any module', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [FakeConfigModule, PrismaModule, FeatureModule],
    }).compile();

    const consumer = moduleRef.get(Consumer, { strict: false });

    expect(consumer.prisma).toBe(
      moduleRef.get(PrismaService, { strict: false }),
    );
  });

  it('disconnects when the application closes', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [FakeConfigModule, PrismaModule],
    }).compile();
    const service = moduleRef.get(PrismaService, { strict: false });
    jest.spyOn(service, 'onModuleInit').mockResolvedValue();
    const disconnect = jest.spyOn(service, '$disconnect').mockResolvedValue();
    await moduleRef.init();

    await moduleRef.close();

    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
