import { jest } from '@jest/globals';
import { setTimeout as pause } from 'node:timers/promises';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { ServiceStart } from '../src/alerts/service-start.js';
import { SourceStateService } from '../src/alerts/source-state.service.js';
import { AppModule } from '../src/app.module.js';
import { CompanyRecorder } from '../src/companies/company-recorder.js';
import { type Env, parseEnv } from '../src/config/env.js';
import {
  LOG_DESTINATION,
  setUpLogging,
} from '../src/logging/logging.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { PrismaSnapshotStore } from '../src/resilience/prisma-snapshot-store.js';
import { MockProvider } from '../src/providers/mock.provider.js';
import { authorization, TEST_JWT_SECRET } from './auth.js';
import { memorySourceState } from './memory-source-state.js';

// Not shared with the other suites: they run in parallel on one database.
const CODE = '24681357';
const row = { provider_code: { provider: 'mock', code: CODE } };

describe('Origin and deadline (e2e)', () => {
  let app: INestApplication<App> | undefined;
  let output = '';

  async function start(changes: Partial<Env> = {}) {
    await app?.close();
    output = '';
    const env = {
      ...parseEnv(process.env),
      JWT_SECRET: TEST_JWT_SECRET,
      PROVIDERS: ['mock'],
      MOCK_FAULT: 'none',
      ...changes,
    };
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ConfigService)
      .useValue({ get: (key: keyof typeof env) => env[key] })
      .overrideProvider(SourceStateService)
      .useFactory(memorySourceState)
      .overrideProvider(ServiceStart)
      .useValue({})
      // Its rows are the business of `persistence.e2e-spec.ts`.
      .overrideProvider(CompanyRecorder)
      .useValue({ record: () => undefined })
      .overrideProvider(LOG_DESTINATION)
      .useValue({ write: (line: string) => (output += line) })
      .compile();
    app = moduleRef.createNestApplication();
    setUpLogging(app);
    await app.init();
  }

  const get = (query = '') =>
    request(app!.getHttpServer())
      .get(`/companies/${CODE}${query}`)
      .set('Authorization', authorization());
  const snapshots = () => app!.get(PrismaService).providerSnapshot;
  const clean = () =>
    snapshots().deleteMany({ where: { provider: 'mock', code: CODE } });

  async function until<T>(
    check: () => T | Promise<T>,
  ): Promise<NonNullable<T>> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const value = await check();
      if (value) return value;
      await pause(20);
    }
    throw new Error('Nothing happened within 4 s');
  }

  const snapshot = () => until(() => snapshots().findUnique({ where: row }));

  afterEach(async () => {
    jest.restoreAllMocks();
    Reflect.deleteProperty(MockProvider.prototype, 'timeoutMs');
    await clean();
    await app?.close();
    app = undefined;
  });

  it('answers from the cache in less than 200 ms', async () => {
    await start();
    const source = jest.spyOn(MockProvider.prototype, 'fetch');
    const live = await get().expect(200);
    expect(live.body).toMatchObject({ sources: { mock: { origin: 'live' } } });

    const durations: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const startedAt = performance.now();
      const cached = await get().expect(200);
      durations.push(performance.now() - startedAt);
      expect(cached.body).toMatchObject({
        sources: {
          mock: {
            origin: 'cache',
            fetchedAt: (
              live.body as { sources: { mock: { fetchedAt: string } } }
            ).sources.mock.fetchedAt,
          },
        },
      });
    }

    expect(source).toHaveBeenCalledTimes(1);
    // The median: one pause of a busy CI runner must not fail the test.
    expect(durations.sort((a, b) => a - b)[2]).toBeLessThan(200);
  });

  it('gives a snapshot at the deadline while the slow source is asked on', async () => {
    await start();
    await clean();
    await get().expect(200);
    const saved = await snapshot();
    // Both attempts of the slow mock end long after the deadline.
    Object.defineProperty(MockProvider.prototype, 'timeoutMs', {
      value: 700,
      configurable: true,
    });
    await start({ MOCK_FAULT: 'slow', REQUEST_DEADLINE_MS: 300 });
    const reads = jest.spyOn(PrismaSnapshotStore.prototype, 'load');

    const response = await get().expect(200);

    expect(response.body).toMatchObject({
      sources: {
        mock: {
          status: 'found',
          origin: 'stale',
          fetchedAt: saved.fetchedAt.toISOString(),
          errorClass: 'transient',
          error: 'timeout',
        },
      },
    });
    expect(output).not.toContain('Retrying');
    await until(() => output.includes('Retrying \\"mock\\"'));

    await get('?stale=false').expect(502);

    // One read for each of the two requests, then one when the shared call ends.
    // Closing the application before that would open the database again.
    await until(() => reads.mock.calls.length === 3);
    await Promise.all(reads.mock.results.map((read) => read.value as unknown));
  });

  it('keeps what the source answers after the deadline', async () => {
    await start({ REQUEST_DEADLINE_MS: 50 });
    await clean();

    // The mock needs 200 ms at least.
    await get().expect(502);

    await snapshot();
    const next = await get().expect(200);
    expect(next.body).toMatchObject({
      sources: { mock: { origin: 'cache' } },
    });
  });

  it('refuses a value of stale that is not a boolean', async () => {
    await start();

    await get('?stale=no').expect(400);
  });
});
