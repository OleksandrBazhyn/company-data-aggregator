import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { ServiceStart } from '../src/alerts/service-start.js';
import { AppModule } from '../src/app.module.js';
import {
  LOG_DESTINATION,
  setUpLogging,
} from '../src/logging/logging.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

// Boots the whole application against a real database.
describe('App (e2e)', () => {
  let app: INestApplication<App>;
  let output = '';

  beforeEach(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      // Its row could not be told apart from a real one, to be cleaned up.
      .overrideProvider(ServiceStart)
      .useValue({})
      .overrideProvider(LOG_DESTINATION)
      .useValue({ write: (line: string) => (output += line) })
      .compile();

    app = moduleFixture.createNestApplication();
    setUpLogging(app);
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
