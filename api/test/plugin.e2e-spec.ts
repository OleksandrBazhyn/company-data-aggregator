import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { ServiceStart } from '../src/alerts/service-start.js';
import { SourceStateService } from '../src/alerts/source-state.service.js';
import { AppModule } from '../src/app.module.js';
import { parseEnv } from '../src/config/env.js';
import { LOG_DESTINATION } from '../src/logging/logging.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { authorization, TEST_JWT_SECRET } from './auth.js';
import { memorySourceState } from './memory-source-state.js';

// Not shared with the other suites: they run in parallel on one database.
const CODE = '86420975';

describe('Plugin source (e2e)', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    process.env['FIXTURE_COMPANY_NAME'] = 'Company of the plugin';
    const env = parseEnv({
      ...process.env,
      JWT_SECRET: TEST_JWT_SECRET,
      // The `.env` of a developer may disable it, which no plugin allows.
      AUTH_DISABLED: 'false',
      PLUGINS: './test/fixtures/plugin/index.mjs',
      PROVIDERS: 'fixture-registry',
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ConfigService)
      .useValue({ get: (key: keyof typeof env) => env[key] })
      .overrideProvider(SourceStateService)
      .useFactory(memorySourceState)
      .overrideProvider(ServiceStart)
      .useValue({})
      .overrideProvider(LOG_DESTINATION)
      .useValue({ write: () => undefined })
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app
      .get(PrismaService)
      .providerSnapshot.deleteMany({ where: { code: CODE } });
    await app.close();
    delete process.env['FIXTURE_COMPANY_NAME'];
  });

  const get = () =>
    request(app.getHttpServer())
      .get(`/companies/${CODE}`)
      .set('Authorization', authorization());

  it('answers from a source which only the configuration names', async () => {
    const first = await get().expect(200);
    const second = await get().expect(200);

    expect(first.body).toMatchObject({
      name: 'Company of the plugin',
      licenses: [{ externalId: 'F-1' }],
      sources: { 'fixture-registry': { status: 'found', origin: 'live' } },
    });
    expect(second.body).toMatchObject({
      sources: { 'fixture-registry': { origin: 'cache' } },
    });
  });
});
