import { jest } from '@jest/globals';
import { Global, type INestApplication, Logger, Module } from '@nestjs/common';
import { HealthIndicatorService } from '@nestjs/terminus';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { HealthModule } from './health.module.js';

describe('HealthController', () => {
  let app: INestApplication<App>;
  const query = jest.fn<() => Promise<unknown>>();

  @Global()
  @Module({
    providers: [{ provide: PrismaService, useValue: { $queryRaw: query } }],
    exports: [PrismaService],
  })
  class FakePrismaModule {}

  let time = 0;

  beforeEach(async () => {
    query.mockReset();
    time = 0;
    jest.spyOn(performance, 'now').mockImplementation(() => time);

    const moduleRef = await Test.createTestingModule({
      imports: [FakePrismaModule, HealthModule],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    jest.useRealTimers();
    await app.close();
    jest.restoreAllMocks();
  });

  const ready = (path = '/health/ready') =>
    request(app.getHttpServer()).get(path);

  // `/health` is the older name of the readiness check.
  describe.each(['/health/ready', '/health'])('GET %s', (path) => {
    it('answers 200 when the database responds', async () => {
      query.mockResolvedValue([]);

      const { body } = await request(app.getHttpServer()).get(path).expect(200);

      expect(body).toMatchObject({
        status: 'ok',
        details: { database: { status: 'up' } },
      });
    });

    it('answers 503 without leaking the reason when the database is down', async () => {
      query.mockRejectedValue(
        new Error('connect ECONNREFUSED postgresql://app:secret@10.0.0.1/db'),
      );

      const response = await request(app.getHttpServer()).get(path).expect(503);

      expect(response.body).toMatchObject({
        status: 'error',
        details: { database: { status: 'down' } },
      });
      expect(response.text).not.toMatch(/secret|ECONNREFUSED|10\.0\.0\.1/);
    });

    // A sleeping database needs seconds to wake up (D-19).
    it.each([
      [200, 4999],
      [503, 5000],
    ])('answers %i to a database silent for %i ms', async (status, ms) => {
      jest.useFakeTimers({
        doNotFake: [
          'nextTick',
          'queueMicrotask',
          'setImmediate',
          'performance',
        ],
      });
      jest.spyOn(Logger.prototype, 'error').mockReturnValue();
      let answer = () => {};
      query.mockReturnValue(
        new Promise<void>((resolve) => (answer = () => resolve())),
      );

      const response = ready(path).then((r) => r.status);
      while (query.mock.calls.length === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      await jest.advanceTimersByTimeAsync(ms);
      answer();

      await expect(response).resolves.toBe(status);
    });
  });

  it.each([
    [200, 503, () => Promise.resolve([]), () => Promise.reject(new Error())],
    [503, 200, () => Promise.reject(new Error()), () => Promise.resolve([])],
  ])(
    'answers %i until the next check, 30 s later, then %i',
    async (before, after, first, then) => {
      jest.spyOn(Logger.prototype, 'error').mockReturnValue();
      query.mockImplementation(first);
      await ready().expect(before);

      query.mockImplementation(then);
      time = 29_999;
      await ready().expect(before);
      await ready('/health').expect(before);
      expect(query).toHaveBeenCalledTimes(1);

      time = 30_000;
      await ready().expect(after);
      expect(query).toHaveBeenCalledTimes(2);
    },
  );

  it('makes requests that arrive during a check wait for it', async () => {
    const entered = jest.spyOn(HealthIndicatorService.prototype, 'check');
    let answer = () => {};
    query.mockReturnValue(
      new Promise<void>((resolve) => (answer = () => resolve())),
    );

    const responses = Promise.all(
      ['/health/ready', '/health', '/health/ready'].map((path) =>
        ready(path).then((response) => response.status),
      ),
    );
    // All three are inside the handler before the database answers.
    while (entered.mock.calls.length < 3) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    answer();

    await expect(responses).resolves.toEqual([200, 200, 200]);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('logs a failure once for each check, not for each request', async () => {
    const logged = jest.spyOn(Logger.prototype, 'error').mockReturnValue();
    query.mockRejectedValue(new Error('down'));

    await ready().expect(503);
    await ready().expect(503);
    expect(logged).toHaveBeenCalledTimes(1);

    time = 30_000;
    await ready().expect(503);
    expect(logged).toHaveBeenCalledTimes(2);
  });

  it('answers /health/live without asking the database', async () => {
    query.mockRejectedValue(new Error('down'));

    const { body } = await request(app.getHttpServer())
      .get('/health/live')
      .expect(200);

    expect(body).toMatchObject({ status: 'ok' });
    expect(query).not.toHaveBeenCalled();
  });
});
