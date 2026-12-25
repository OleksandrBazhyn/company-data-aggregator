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
import { parseEnv } from '../src/config/env.js';
import { LOG_DESTINATION } from '../src/logging/logging.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpFailure } from '../src/providers/http-failure.js';
import {
  MockProvider,
  type MockFault,
} from '../src/providers/mock.provider.js';
import { authorization, TEST_JWT_SECRET } from './auth.js';
import { memorySourceState } from './memory-source-state.js';

const CODE = '13572468';
const row = { provider_code: { provider: 'mock', code: CODE } };

// Every `start` is a new application: nothing but the database survives.
describe('Snapshots after a restart (e2e)', () => {
  let app: INestApplication<App> | undefined;

  async function start(fault: MockFault = 'none') {
    await app?.close();
    // The environment is read once, when AppModule is imported.
    const env = {
      ...parseEnv(process.env),
      JWT_SECRET: TEST_JWT_SECRET,
      PROVIDERS: ['mock'],
      MOCK_FAULT: fault,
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
    return app;
  }

  const get = () =>
    request(app!.getHttpServer())
      .get(`/companies/${CODE}`)
      .set('Authorization', authorization());
  const prisma = () => app!.get(PrismaService);
  const clean = () =>
    prisma().providerSnapshot.deleteMany({
      where: { provider: 'mock', code: CODE },
    });

  /** A live answer, then the write that nobody waits for. */
  async function remember() {
    await start();
    await clean();
    await get().expect(200);
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const saved = await prisma().providerSnapshot.findUnique({ where: row });
      if (saved) return saved;
      await pause(20);
    }
    throw new Error('The snapshot was not written within 2 s');
  }

  afterEach(async () => {
    jest.restoreAllMocks();
    Reflect.deleteProperty(MockProvider.prototype, 'timeoutMs');
    await clean();
    await app?.close();
    app = undefined;
  });

  it.each([
    ['server_error', 'transient', 'http'],
    ['slow', 'transient', 'timeout'],
    ['forbidden', 'blocked', 'auth'],
  ] as const)(
    'serves stale data with its time when the source is %s',
    async (fault, errorClass, error) => {
      const saved = await remember();
      // So that the test does not sit out the default timeout.
      if (fault === 'slow') {
        Object.defineProperty(MockProvider.prototype, 'timeoutMs', {
          value: 50,
          configurable: true,
        });
      }
      await start(fault);

      const response = await get().expect(200);

      expect(response.body).toMatchObject({
        name: `Demo-company ${CODE}`,
        sources: {
          mock: {
            status: 'found',
            origin: 'stale',
            fetchedAt: saved.fetchedAt.toISOString(),
            errorClass,
            error,
          },
        },
      });
    },
  );

  it.each([400, 401, 422])('serves no old data on %i', async (status) => {
    await remember();
    jest
      .spyOn(MockProvider.prototype, 'fetch')
      .mockResolvedValue(httpFailure(status));
    await start();

    await get().expect(502);
  });
});
