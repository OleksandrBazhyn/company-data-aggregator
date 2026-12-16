import { jest } from '@jest/globals';
import type { INestApplication } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { HealthController } from './health.controller.js';

describe('HealthController', () => {
  let app: INestApplication<App>;
  const query = jest.fn<() => Promise<unknown>>();

  beforeEach(async () => {
    query.mockReset();

    const moduleRef = await Test.createTestingModule({
      imports: [TerminusModule.forRoot({ logger: false })],
      controllers: [HealthController],
      providers: [{ provide: PrismaService, useValue: { $queryRaw: query } }],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('answers 200 when the database responds', async () => {
    query.mockResolvedValue([]);

    const { body } = await request(app.getHttpServer())
      .get('/health')
      .expect(200);

    expect(body).toMatchObject({
      status: 'ok',
      details: { database: { status: 'up' } },
    });
  });

  it('answers 503 without leaking the reason when the database is down', async () => {
    query.mockRejectedValue(
      new Error('connect ECONNREFUSED postgresql://app:secret@10.0.0.1/db'),
    );

    const response = await request(app.getHttpServer())
      .get('/health')
      .expect(503);

    expect(response.body).toMatchObject({
      status: 'error',
      details: { database: { status: 'down' } },
    });
    expect(response.text).not.toMatch(/secret|ECONNREFUSED|10\.0\.0\.1/);
  });

  // Real timers: the request goes over HTTP, so the test takes about a second.
  it('answers 503 when the database does not respond at all', async () => {
    query.mockReturnValue(new Promise(() => undefined));

    const { body } = await request(app.getHttpServer())
      .get('/health')
      // Without the deadline in the controller the request would hang.
      .timeout(3000)
      .expect(503);

    expect(body).toMatchObject({
      status: 'error',
      details: { database: { status: 'down' } },
    });
  });
});
