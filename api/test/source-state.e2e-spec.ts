import { jest } from '@jest/globals';
import { setTimeout as pause } from 'node:timers/promises';
import { Logger } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { PrismaSourceStateStore } from '../src/alerts/prisma-source-state-store.js';
import { AlertsModule } from '../src/alerts/alerts.module.js';
import { SourceStateService } from '../src/alerts/source-state.service.js';
import { parseEnv } from '../src/config/env.js';
import type { PrismaPromise } from '../src/generated/prisma/internal/prismaNamespace.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpFailure } from '../src/providers/http-failure.js';
import { ServiceStart } from '../src/alerts/service-start.js';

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
    await prisma.outboxEvent.deleteMany({ where: { source: SOURCE } });
  };

  const outbox = () =>
    prisma.outboxEvent.findMany({
      where: { source: SOURCE },
      orderBy: { occurredAt: 'asc' },
    });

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
    })
      // Its event names no source, so it could not be cleaned up.
      .overrideProvider(ServiceStart)
      .useValue({})
      .compile();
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
      unhealthySince: null,
    });
    // One event for each change, and none for what changed nothing.
    const events = await outbox();
    expect(events).toMatchObject([
      { type: 'source.down', severity: 'critical', attempts: 0 },
      { type: 'source.recovered', severity: 'info', attempts: 0 },
    ]);
    expect(events[1]!.details).toEqual({
      downtimeSec: Math.round(
        (rows[1]!.at.getTime() - rows[0]!.at.getTime()) / 1000,
      ),
    });
  });

  it('keeps an event over a restart, still waiting to be delivered', async () => {
    await clean();
    const service = await start();
    service.onCall(SOURCE, httpFailure(403), true);
    const [stored] = await historyOf(1);

    await start();

    expect(await outbox()).toEqual([
      {
        id: expect.any(String) as string,
        type: 'source.auth_failed',
        severity: 'critical',
        source: SOURCE,
        occurredAt: stored!.at,
        message: `${SOURCE}: auth_failed after blocked/auth, 1 in a row`,
        details: { reason: 'auth', failures: 1 },
        attempts: 0,
        nextAttemptAt: expect.any(Date) as Date,
        claimedUntil: null,
        deliveredAt: null,
        droppedAt: null,
      },
    ]);
  });

  it('writes a change once, however often it is sent', async () => {
    await clean();
    await start();
    const store = new PrismaSourceStateStore(prisma);
    const at = new Date();
    const current = {
      source: SOURCE,
      state: 'down',
      lastSuccessAt: null,
      lastFailureAt: at,
      unhealthySince: at,
    } as const;
    const transition = {
      id: `${SOURCE}-twice`,
      from: 'healthy',
      to: 'down',
      errorClass: 'transient',
      reason: 'http',
      failures: 5,
      at,
      lastSuccessAt: null,
      unhealthySince: at,
    } as const;

    await store.save(current, transition);
    await store.save(current, transition);

    expect(await history()).toHaveLength(1);
    expect(await outbox()).toMatchObject([{ id: transition.id }]);
  });

  it.each(['outboxEvent', 'sourceTransition'] as const)(
    'writes nothing of a change when the write to %s fails',
    async (table) => {
      await clean();
      const service = await start();
      const error = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => {});
      // A second row with one id, which the database refuses.
      const delegate = prisma[table] as unknown as {
        create(args: { data: object }): PrismaPromise<unknown>;
      };
      const create = delegate.create.bind(delegate);
      const taken = {
        id: `${SOURCE}-taken`,
        source: SOURCE,
        ...(table === 'outboxEvent'
          ? {
              type: 'source.down',
              severity: 'critical',
              occurredAt: new Date(),
              message: 'taken',
              details: {},
            }
          : { from: 'HEALTHY', to: 'DOWN', failures: 1, at: new Date() }),
      };
      await create({ data: taken });
      const spy = jest
        .spyOn(delegate, 'create')
        .mockImplementation(({ data }) =>
          create({ data: { ...data, id: taken.id } }),
        );

      service.onCall(SOURCE, httpFailure(403), true);
      await app!.close();
      app = undefined;

      // The write, and one more attempt on shutdown.
      expect(spy).toHaveBeenCalledTimes(2);
      expect(error).toHaveBeenCalledWith(
        `Source state write failed for "${SOURCE}": P2002`,
      );
      spy.mockRestore();
      error.mockRestore();
      await start();
      expect(await history()).toHaveLength(
        table === 'sourceTransition' ? 1 : 0,
      );
      expect(await outbox()).toHaveLength(table === 'outboxEvent' ? 1 : 0);
      expect(
        await prisma.sourceStatus.findUnique({ where: { source: SOURCE } }),
      ).toBeNull();
    },
  );

  it('stores a change made while the application stops', async () => {
    await clean();
    const service = await start();
    onStop = () => service.onOpen(SOURCE, httpFailure(503));
    await app!.close();
    onStop = undefined;
    app = undefined;

    await start();

    expect(await history()).toMatchObject([{ to: 'DOWN' }]);
    expect(await outbox()).toMatchObject([{ type: 'source.down' }]);
  });
});
