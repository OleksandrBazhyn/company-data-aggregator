import { jest } from '@jest/globals';
import { Global, Logger, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { parseEnv } from '../config/env.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AlertsModule } from './alerts.module.js';
import { HEARTBEAT_INTERVAL_MS } from './heartbeat.js';

const URL_OF_MONITOR = 'http://127.0.0.1:1/beat';

describe('AlertsModule', () => {
  const prisma = {
    lastOperationFailed: false,
    ping: jest.fn(() => Promise.resolve()),
    sourceStatus: { findMany: () => Promise.resolve([]) },
    outboxEvent: { create: () => Promise.resolve() },
  };

  @Global()
  @Module({
    providers: [{ provide: PrismaService, useValue: prisma }],
    exports: [PrismaService],
  })
  class FakePrismaModule {}

  const before = { ...process.env };

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    process.env = before;
  });

  // Without it the monitor would hear nothing, and no other test would say so.
  it('beats to HEARTBEAT_URL by the state of the database of the application', async () => {
    Object.assign(process.env, {
      DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
      HEARTBEAT_URL: URL_OF_MONITOR,
      ALERT_WEBHOOK_URL: '',
    });
    jest.useFakeTimers();
    jest.spyOn(Logger.prototype, 'warn').mockReturnValue();
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.resolve(new Response('ok')));
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          validate: (raw) =>
            parseEnv(raw as Record<string, string | undefined>),
        }),
        FakePrismaModule,
        AlertsModule,
      ],
    }).compile();
    await moduleRef.init();

    await jest.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([URL_OF_MONITOR]);
    prisma.lastOperationFailed = true;
    await jest.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
    expect(prisma.ping).toHaveBeenCalledTimes(1);

    await moduleRef.close();
    expect(jest.getTimerCount()).toBe(0);
  });
});
