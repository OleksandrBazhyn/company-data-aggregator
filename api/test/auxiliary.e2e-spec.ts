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
import { LOG_DESTINATION } from '../src/logging/logging.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { authorization, TEST_JWT_SECRET } from './auth.js';
import { memorySourceState } from './memory-source-state.js';

// Not shared with the other suites: they run in parallel on one database.
const CODE = '97531864';

interface Body {
  certificates: Record<string, unknown>[];
  sources: Record<string, { fetchedAt?: string }>;
}

describe('Auxiliary source (e2e)', () => {
  let app: INestApplication<App> | undefined;

  async function start(changes: Partial<Env> = {}) {
    const env = {
      ...parseEnv(process.env),
      JWT_SECRET: TEST_JWT_SECRET,
      PROVIDERS: ['mock', 'mock-requests'],
      MOCK_FAULT: 'none',
      MOCK_REQUESTS_FAULT: 'none',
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
      .useValue({ write: () => undefined })
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
  }

  const get = () =>
    request(app!.getHttpServer())
      .get(`/companies/${CODE}`)
      .set('Authorization', authorization());
  const snapshots = () => app!.get(PrismaService).providerSnapshot;
  const clean = () => snapshots().deleteMany({ where: { code: CODE } });

  /** Nobody waits for the writes, and one landing after `clean` would stay. */
  async function written(count: number) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if ((await snapshots().count({ where: { code: CODE } })) === count)
        return;
      await pause(20);
    }
    throw new Error('The snapshots were not written within 2 s');
  }

  afterEach(async () => {
    await clean();
    await app?.close();
    app = undefined;
  });

  it('completes the certificates and returns no requests', async () => {
    await start();
    await clean();

    const response = await get().expect(200);

    const { certificates } = response.body as Body;
    expect(certificates).toHaveLength(4);
    for (const certificate of certificates) {
      expect(certificate).toHaveProperty('phone', '+380000000000');
    }
    expect(response.body).not.toHaveProperty('certificateRequests');
    expect(response.text).not.toContain('submittedAt');
    await written(2);
  });

  it('answers with the certificates as they are when it is broken', async () => {
    await start({ MOCK_REQUESTS_FAULT: 'server_error' });
    await clean();

    const response = await get().expect(200);

    const { certificates } = response.body as Body;
    expect(certificates).toHaveLength(4);
    for (const certificate of certificates) {
      expect(certificate).not.toHaveProperty('phone');
    }
    expect(response.body).toMatchObject({
      sources: {
        mock: { status: 'found' },
        'mock-requests': { status: 'failed', errorClass: 'transient' },
      },
    });
    await written(1);
  });

  it('is not asked again about known certificates, also after a restart', async () => {
    await start();
    await clean();
    const first = await get().expect(200);
    await written(2);
    await app!.close();

    // Broken now: an answer with contacts cannot come from a call to it.
    await start({ MOCK_REQUESTS_FAULT: 'server_error' });
    const second = await get().expect(200);

    const before = first.body as Body;
    const after = second.body as Body;
    expect(after.certificates).toEqual(before.certificates);
    expect(after).toMatchObject({
      sources: {
        mock: { origin: 'live' },
        'mock-requests': {
          status: 'found',
          origin: 'cache',
          fetchedAt: before.sources['mock-requests']!.fetchedAt,
        },
      },
    });

    const refreshed = await get().query({ refresh: true }).expect(200);
    expect(refreshed.body).toMatchObject({
      sources: { 'mock-requests': { status: 'found', origin: 'stale' } },
    });
  });
});
