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
const CODE = '86420975';

interface Body {
  certificates: { serial: string; status: string }[];
  sources: Record<string, { origin?: string }>;
}

describe('Fallback source (e2e)', () => {
  let app: INestApplication<App> | undefined;

  async function start(changes: Partial<Env> = {}) {
    await app?.close();
    const env = {
      ...parseEnv(process.env),
      JWT_SECRET: TEST_JWT_SECRET,
      PROVIDERS: ['mock', 'mock-fallback'],
      MOCK_FAULT: 'none',
      MOCK_FALLBACK_FAULT: 'none',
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
      .useValue({ record: () => undefined, room: () => Promise.resolve() })
      .overrideProvider(LOG_DESTINATION)
      .useValue({ write: () => undefined })
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
  }

  const get = (query = '') =>
    request(app!.getHttpServer())
      .get(`/companies/${CODE}${query}`)
      .set('Authorization', authorization());
  const snapshots = () => app!.get(PrismaService).providerSnapshot;
  const clean = () => snapshots().deleteMany({ where: { code: CODE } });
  const stored = () =>
    snapshots().findMany({
      where: { code: CODE },
      select: { provider: true },
    });

  /** Nobody waits for the write of a snapshot. */
  async function written() {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if ((await stored()).length > 0) return;
      await pause(20);
    }
    throw new Error('The snapshot was not written within 2 s');
  }

  const origins = ({ sources }: Body) =>
    Object.entries(sources).map(([name, state]) => [name, state.origin]);

  afterEach(async () => {
    await clean();
    await app?.close();
    app = undefined;
  });

  it('answers from the cache, then live, then stale, then partial', async () => {
    await start();
    await clean();

    const live = await get().expect(200);
    expect(origins(live.body as Body)).toEqual([['mock', 'live']]);
    const cached = await get().expect(200);
    expect(origins(cached.body as Body)).toEqual([['mock', 'cache']]);
    await written();

    await start({ MOCK_FAULT: 'server_error' });
    const stale = await get().expect(200);
    expect(origins(stale.body as Body)).toEqual([['mock', 'stale']]);

    await clean();
    const partial = await get().expect(200);
    const body = partial.body as Body;
    expect(body.sources).toMatchObject({
      mock: { status: 'failed', errorClass: 'transient' },
      'mock-fallback': {
        status: 'found',
        origin: 'partial',
        unavailable: ['name', 'licenses', 'vat'],
      },
    });
    const serials = body.certificates.map((c) => c.serial);
    expect(serials).toHaveLength(4);
    expect(new Set(serials).size).toBe(4);
    expect(body.certificates.map((c) => c.status)).not.toContain('active');
    // It is kept nowhere, so it cannot come back as the stale answer.
    await pause(100);
    expect(await stored()).toEqual([]);
    const again = await get().expect(200);
    expect(origins(again.body as Body)).toEqual([
      ['mock', undefined],
      ['mock-fallback', 'partial'],
    ]);
  });

  it('keeps the order on a refresh', async () => {
    await start();
    await clean();
    await get().expect(200);
    await written();
    await start({ MOCK_FAULT: 'server_error' });

    const stale = await get('?refresh=true').expect(200);
    expect(origins(stale.body as Body)).toEqual([['mock', 'stale']]);

    await clean();
    for (let i = 0; i < 2; i += 1) {
      const partial = await get('?refresh=true').expect(200);
      expect(origins(partial.body as Body)).toEqual([
        ['mock', undefined],
        ['mock-fallback', 'partial'],
      ]);
    }
  });

  it('gives partial data to a consumer who takes no stale data', async () => {
    await start();
    await clean();
    await get().expect(200);
    await written();
    await start({ MOCK_FAULT: 'forbidden' });

    const response = await get('?stale=false').expect(200);

    expect(response.body).toMatchObject({
      sources: {
        mock: { status: 'failed', errorClass: 'blocked' },
        'mock-fallback': { origin: 'partial' },
      },
    });
  });

  it('answers 502 when the fallback is broken too', async () => {
    await start({
      MOCK_FAULT: 'server_error',
      MOCK_FALLBACK_FAULT: 'server_error',
    });
    await clean();

    await get().expect(502);
  });
});
