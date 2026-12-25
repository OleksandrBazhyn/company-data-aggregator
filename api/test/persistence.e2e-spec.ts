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
const CODE = '86421358';

describe('Persistence of a lookup (e2e)', () => {
  let app: INestApplication<App> | undefined;

  async function start() {
    const env = {
      ...parseEnv(process.env),
      JWT_SECRET: TEST_JWT_SECRET,
      PROVIDERS: ['mock', 'mock-requests'],
      MOCK_FAULT: 'none',
      MOCK_REQUESTS_FAULT: 'none',
    };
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
    return app;
  }

  async function stop() {
    await app?.close();
    app = undefined;
  }

  const clean = async () => {
    const prisma = (await start()).get(PrismaService);
    await prisma.company.deleteMany({ where: { edrpou: CODE } });
    await prisma.providerSnapshot.deleteMany({ where: { code: CODE } });
    await stop();
  };

  beforeEach(clean);
  afterEach(async () => {
    await stop();
    await clean();
  });

  it('is complete once the application is closed', async () => {
    const first = await start();
    await request(first.getHttpServer())
      .get(`/companies/${CODE}`)
      .set('Authorization', authorization())
      .expect(200);
    // At once: the write has to survive the shutdown.
    await stop();

    const prisma = (await start()).get(PrismaService);
    const company = await prisma.company.findUnique({
      where: { edrpou: CODE },
      include: { certificates: true, licenses: true, vatInfo: true },
    });
    expect(company).toMatchObject({ name: `Demo-company ${CODE}` });
    expect(company?.certificates).toHaveLength(4);
    for (const certificate of company!.certificates) {
      expect(certificate).toMatchObject({
        source: 'mock',
        phone: '+380000000000',
      });
    }
    expect(company?.licenses).toHaveLength(2);
    expect(company?.vatInfo).toMatchObject([{ source: 'mock' }]);
  });
});
