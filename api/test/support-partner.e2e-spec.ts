import { setTimeout as pause } from 'node:timers/promises';
import { jest } from '@jest/globals';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { ServiceStart } from '../src/alerts/service-start.js';
import { SourceStateService } from '../src/alerts/source-state.service.js';
import { AppModule } from '../src/app.module.js';
import { CompanyRecorder } from '../src/companies/company-recorder.js';
import { parseEnv } from '../src/config/env.js';
import { LOG_DESTINATION } from '../src/logging/logging.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { MockPartnerProvider } from '../src/providers/mock.provider.js';
import { authorization, TEST_JWT_SECRET } from './auth.js';
import { memorySourceState } from './memory-source-state.js';

// Not shared with the other suites: they run in parallel on one database.
const CODE = '31415926';
/** Past the time the partner mock counts as fresh. */
const LATER_MS = 11 * 60 * 1000;
const plugin = globalThis as { fixtureReportsUntil?: string };

describe('Support partner (e2e)', () => {
  let app: INestApplication<App>;
  const calls = jest.spyOn(MockPartnerProvider.prototype, 'fetch');

  const snapshots = () => app.get(PrismaService).providerSnapshot;
  const clean = () => snapshots().deleteMany({ where: { code: CODE } });

  beforeAll(async () => {
    const env = parseEnv({
      ...process.env,
      JWT_SECRET: TEST_JWT_SECRET,
      AUTH_DISABLED: 'false',
      PLUGINS: './test/fixtures/licenses-plugin.mjs',
      PROVIDERS: 'fixture-licenses,mock-partner',
      MOCK_PARTNER_FAULT: 'none',
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ConfigService)
      .useValue({ get: (key: keyof typeof env) => env[key] })
      .overrideProvider(SourceStateService)
      .useFactory(memorySourceState)
      .overrideProvider(ServiceStart)
      .useValue({})
      .overrideProvider(CompanyRecorder)
      .useValue({ record: () => undefined })
      .overrideProvider(LOG_DESTINATION)
      .useValue({ write: () => undefined })
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await clean();
  });

  afterAll(async () => {
    jest.useRealTimers();
    await clean();
    await app.close();
    delete plugin.fixtureReportsUntil;
  });

  const get = () =>
    request(app.getHttpServer())
      .get(`/companies/${CODE}`)
      .set('Authorization', authorization())
      .expect(200);

  /** Nobody waits for the writes. */
  async function written() {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const where = { code: CODE, provider: 'mock-partner' };
      if (await snapshots().count({ where })) return;
      await pause(20);
    }
    throw new Error('The snapshot was not written within 2 s');
  }

  /** Moves only the clock, so that the cache lets go of its answers. */
  function later() {
    jest.useFakeTimers({
      now: Date.now() + LATER_MS,
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
  }

  it('asks the partner source again only once the reporting module changes', async () => {
    const first = await get();
    expect(first.body).toMatchObject({
      supportPartner: 'Demo-support',
      sources: { 'mock-partner': { status: 'found', origin: 'live' } },
    });
    expect(calls).toHaveBeenCalledTimes(1);
    await written();

    later();
    const second = await get();
    expect(second.body).toMatchObject({
      supportPartner: 'Demo-support',
      sources: { 'mock-partner': { status: 'found', origin: 'cache' } },
    });
    expect(calls).toHaveBeenCalledTimes(1);

    plugin.fixtureReportsUntil = '2031-01-01';
    const third = await get();
    expect(third.body).toMatchObject({
      sources: { 'mock-partner': { status: 'found', origin: 'live' } },
    });
    expect(calls).toHaveBeenCalledTimes(2);
  });
});
