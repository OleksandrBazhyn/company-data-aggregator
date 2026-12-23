import { jest } from '@jest/globals';
import { setTimeout as pause } from 'node:timers/promises';
import { Logger } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { AlertsModule } from '../src/alerts/alerts.module.js';
import { SourceStateService } from '../src/alerts/source-state.service.js';
import { parseEnv } from '../src/config/env.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpFailure } from '../src/providers/http-failure.js';

// Its own name, so that the other suites do not write to these rows.
const SOURCE = 'e2e-source-state';
const fetchedAt = '2026-01-01T00:00:00.000Z';

describe('Source state in the database (e2e)', () => {
  let app: TestingModule | undefined;
  let prisma: PrismaService;

  const history = () =>
    prisma.sourceTransition.findMany({
      where: { source: SOURCE },
      orderBy: { at: 'asc' },
    });
  const clean = async () => {
    await prisma.sourceStatus.deleteMany({ where: { source: SOURCE } });
    await prisma.sourceTransition.deleteMany({ where: { source: SOURCE } });
  };

  /** Runs while the application closes, after every `onModuleDestroy`. */
  let onStop: (() => void) | undefined;

  /** A new application: only the database survives from the one before. */
  async function start() {
    await app?.close();
    app = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          validate: (raw) =>
            parseEnv(raw as Record<string, string | undefined>),
        }),
        PrismaModule,
        AlertsModule,
      ],
      providers: [
        {
          provide: 'PROBE',
          useValue: { beforeApplicationShutdown: () => onStop?.() },
        },
      ],
    }).compile();
    prisma = app.get(PrismaService);
    const service = app.get(SourceStateService);
    service.register(SOURCE);
    await app.init();
    return service;
  }

  /** The writes are behind the calls, so they are waited for. */
  async function historyOf(length: number) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const rows = await history();
      if (rows.length >= length) return rows;
      await pause(20);
    }
    throw new Error(`The history did not reach ${length} rows within 2 s`);
  }

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockReturnValue();
    await start();
    await clean();
  });

  afterAll(async () => {
    await clean();
    await app?.close();
    jest.restoreAllMocks();
  });

  it('keeps a source down over a restart and records its recovery', async () => {
    const before = await start();
    before.onCall(SOURCE, httpFailure(503), true);
    before.onOpen(SOURCE, httpFailure(503));

    // At once: the write has to survive the shutdown.
    const succeed = (service: SourceStateService) => {
      for (let i = 0; i < 3; i += 1) {
        service.onCall(SOURCE, { status: 'not_found', fetchedAt }, true);
      }
    };
    const early = await start();
    expect(early.state(SOURCE)).toBe('down');
    // The quiet time since the failure goes on after the restart.
    succeed(early);
    expect(early.state(SOURCE)).toBe('down');

    // As if the quiet time had passed, which the test does not sit out.
    await start();
    await prisma.sourceStatus.update({
      where: { source: SOURCE },
      data: { lastFailureAt: new Date(Date.now() - 300_000) },
    });
    const after = await start();
    succeed(after);

    const rows = await historyOf(2);
    expect(rows).toMatchObject([
      { from: 'HEALTHY', to: 'DOWN', errorClass: 'transient', reason: 'http' },
      { from: 'DOWN', to: 'HEALTHY', errorClass: null, reason: null },
    ]);
    expect(
      await prisma.sourceStatus.findUnique({ where: { source: SOURCE } }),
    ).toEqual({
      source: SOURCE,
      state: 'HEALTHY',
      lastSuccessAt: rows[1]!.lastSuccessAt,
      lastFailureAt: expect.any(Date) as Date,
    });
  });

  it('stores a change made while the application stops', async () => {
    await clean();
    const service = await start();
    onStop = () => service.onOpen(SOURCE, httpFailure(503));
    await app!.close();
    onStop = undefined;
    app = undefined;

    await start();

    expect(await history()).toMatchObject([{ to: 'DOWN' }]);
  });
});
