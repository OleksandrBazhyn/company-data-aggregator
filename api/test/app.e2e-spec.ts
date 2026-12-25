import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { ServiceStart } from '../src/alerts/service-start.js';
import { AppModule } from '../src/app.module.js';
import { parseEnv } from '../src/config/env.js';
import { setUpApp } from '../src/http/set-up-app.js';
import { LOG_DESTINATION } from '../src/logging/logging.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { authorization, TEST_JWT_SECRET } from './auth.js';

// Boots the whole application against a real database.
describe('App (e2e)', () => {
  let app: NestExpressApplication;
  let output = '';

  beforeEach(async () => {
    output = '';
    const env = {
      ...parseEnv(process.env),
      AUTH_DISABLED: false,
      JWT_SECRET: TEST_JWT_SECRET,
      METRICS_TOKEN: undefined,
    };
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ConfigService)
      .useValue({ get: (key: keyof typeof env) => env[key] })
      // Its row could not be told apart from a real one, to be cleaned up.
      .overrideProvider(ServiceStart)
      .useValue({})
      .overrideProvider(LOG_DESTINATION)
      .useValue({ write: (line: string) => (output += line) })
      .compile();

    app = moduleFixture.createNestApplication<NestExpressApplication>();
    setUpApp(app);
    await app.init();
  });

  it('writes a masked JSON record with the id of the request', async () => {
    const response = await request(app.getHttpServer()).get(
      '/nowhere/1234567890',
    );

    expect(output).not.toContain('1234567890');
    const records = output
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as object);
    expect(records).toContainEqual(
      expect.objectContaining({
        reqId: response.headers['x-request-id'],
        msg: 'request completed',
      }),
    );
  });

  it('closes the companies and the metrics, but not the health checks', async () => {
    const get = (path: string) => request(app.getHttpServer()).get(path);

    await get('/companies/12345678').expect(401);
    await get('/metrics').expect(401);
    for (const path of ['/health', '/health/live', '/health/ready']) {
      await get(path).expect(200);
    }
  });

  it('keeps the token of a request out of the log', async () => {
    const header = authorization();

    await request(app.getHttpServer())
      .get('/companies/abc')
      .set('Authorization', header)
      .expect(400);

    expect(output).toContain('/companies/abc');
    expect(output).not.toContain(header.split('.')[1]);
  });

  it('/health (GET)', () => {
    return request(app.getHttpServer())
      .get('/health')
      .expect(200)
      .expect((res) => {
        expect(res.body).toMatchObject({
          status: 'ok',
          details: { database: { status: 'up' } },
        });
      });
  });

  it('/health/ready turns red at the first check without the database', async () => {
    let time = 0;
    jest.spyOn(performance, 'now').mockImplementation(() => time);
    const ready = () => request(app.getHttpServer()).get('/health/ready');
    await ready().expect(200);

    jest
      .spyOn(app.get(PrismaService), '$queryRaw')
      .mockRejectedValue(new Error('connect ECONNREFUSED'));
    // The last result stands for 30 s (D-19).
    await ready().expect(200);
    time = 30_000;

    await ready().expect(503);
    await request(app.getHttpServer()).get('/health/live').expect(200);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await app.close();
  });
});
