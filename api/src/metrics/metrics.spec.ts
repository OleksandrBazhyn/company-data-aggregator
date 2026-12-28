import { jest } from '@jest/globals';
import { get as httpGet } from 'node:http';
import { type INestApplication, Logger } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { CompaniesModule } from '../companies/companies.module.js';
import { CompanyRecorder } from '../companies/company-recorder.js';
import { parseEnv } from '../config/env.js';
import { HealthModule } from '../health/health.module.js';
import {
  LOG_DESTINATION,
  LoggingModule,
  setUpLogging,
} from '../logging/logging.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { httpFailure } from '../providers/http-failure.js';
import { MockProvider } from '../providers/mock.provider.js';
import { MetricsModule, setUpMetrics } from './metrics.module.js';

const CODE = '12345678';
const TAX_NUMBER = '1234567890';
const METRICS_TOKEN = 'invented-metrics-token';

describe('GET /metrics', () => {
  let app: INestApplication<App>;
  let output = '';
  let source: jest.Spied<MockProvider['fetch']>;
  const query = jest.fn<() => Promise<unknown>>();

  const get = (path: string) => {
    const pending = request(app.getHttpServer()).get(path);
    return path === '/metrics'
      ? pending.set('Authorization', `Bearer ${METRICS_TOKEN}`)
      : pending;
  };
  const scrape = async () => (await get('/metrics').expect(200)).text;

  /** The value of one series, `undefined` if there is no such series. */
  async function value(name: string, labels: Record<string, string>) {
    const line = (await scrape())
      .split('\n')
      .find(
        (l) =>
          l.startsWith(`${name}{`) &&
          Object.entries(labels).every(([k, v]) => l.includes(`${k}="${v}"`)),
      );
    return line === undefined ? undefined : Number(line.split(' ').at(-1));
  }

  beforeEach(async () => {
    output = '';
    query.mockReset().mockResolvedValue([]);
    source = jest.spyOn(MockProvider.prototype, 'fetch').mockResolvedValue({
      status: 'found',
      fetchedAt: '2026-01-01T00:00:00.000Z',
      data: { name: 'Демо-компанія' },
    });

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          ignoreEnvVars: true,
          validate: () =>
            parseEnv({
              DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
              // A fallback would answer for the source which these tests break.
              PROVIDERS: 'mock,mock-requests',
              BREAKER_FAILURES: '2',
              METRICS_TOKEN,
            }),
        }),
        LoggingModule,
        PrismaModule,
        CompaniesModule,
        HealthModule,
        MetricsModule,
      ],
    })
      .overrideProvider(CompanyRecorder)
      .useValue({ record: () => undefined })
      .overrideProvider(PrismaService)
      .useValue({
        $queryRaw: query,
        providerSnapshot: {
          findUnique: () => Promise.resolve(null),
          upsert: () => Promise.resolve(),
        },
        sourceStatus: {
          findMany: () => Promise.resolve([]),
          upsert: () => Promise.resolve(),
        },
        sourceTransition: { create: () => Promise.resolve() },
        outboxEvent: { create: () => Promise.resolve() },
        $transaction: (queries: Promise<unknown>[]) => Promise.all(queries),
      })
      .overrideProvider(LOG_DESTINATION)
      .useValue({ write: (line: string) => (output += line) })
      .compile();

    app = moduleRef.createNestApplication();
    setUpLogging(app);
    setUpMetrics(app);
    await app.init();
    // Only what the requests write.
    output = '';
    // No pause before a retry. Not before the start: Nest names modules with it.
    jest.spyOn(Math, 'random').mockReturnValue(0);
  });

  afterEach(async () => {
    await app.close();
    jest.restoreAllMocks();
    Logger.overrideLogger(false);
  });

  it('answers in the Prometheus text format without the database', async () => {
    const response = await get('/metrics').expect(200);

    expect(response.headers['content-type']).toMatch(
      /^text\/plain; version=0\.0\.4/,
    );
    expect(response.text).toContain('process_cpu_seconds_total');
    expect(query).not.toHaveBeenCalled();
  });

  it('counts calls to a source, their time and cache hits', async () => {
    await get(`/companies/${CODE}`).expect(200);
    await get(`/companies/${CODE}`).expect(200);

    const mock = { source: 'mock' };
    expect(
      await value('source_calls_total', { ...mock, outcome: 'found' }),
    ).toBe(1);
    expect(await value('source_call_duration_seconds_count', mock)).toBe(1);
    expect(
      await value('source_cache_lookups_total', { ...mock, result: 'miss' }),
    ).toBe(1);
    expect(
      await value('source_cache_lookups_total', { ...mock, result: 'hit' }),
    ).toBe(1);
  });

  it('shows every outcome and lookup of a source as zero from the start', async () => {
    const outcomes = [
      'found',
      'not_found',
      'unknown',
      'transient',
      'blocked',
      'bad_content',
      'our_fault',
    ];
    for (const outcome of outcomes) {
      expect(
        await value('source_calls_total', { source: 'mock', outcome }),
      ).toBe(0);
    }
    for (const result of ['hit', 'miss']) {
      expect(
        await value('source_cache_lookups_total', { source: 'mock', result }),
      ).toBe(0);
    }
  });

  it('does not count a refresh as a cache lookup', async () => {
    await get(`/companies/${CODE}?refresh=true`).expect(200);

    for (const result of ['hit', 'miss']) {
      expect(
        await value('source_cache_lookups_total', { source: 'mock', result }),
      ).toBe(0);
    }
  });

  it('counts each attempt, but not what the open breaker refuses', async () => {
    source.mockResolvedValue(httpFailure(503));
    const calls = () =>
      value('source_calls_total', { source: 'mock', outcome: 'transient' });
    const state = (name: string) =>
      value('source_breaker_state', { source: 'mock', state: name });

    expect(await state('closed')).toBe(1);
    expect(await state('open')).toBe(0);

    await get(`/companies/${CODE}`).expect(502);
    expect(await calls()).toBe(2);
    expect(await state('closed')).toBe(0);
    expect(await state('open')).toBe(1);

    await get(`/companies/${CODE}`).expect(502);
    expect(await calls()).toBe(2);
  });

  it('shows the state of each source', async () => {
    const state = (name: string) =>
      value('source_state', { source: 'mock', state: name });
    expect(await state('healthy')).toBe(1);
    expect(await state('auth_failed')).toBe(0);

    source.mockResolvedValue(httpFailure(403));
    await get(`/companies/${CODE}`).expect(502);

    expect(await state('healthy')).toBe(0);
    expect(await state('auth_failed')).toBe(1);
  });

  it('counts requests by the route template, never by the code', async () => {
    await get(`/companies/${TAX_NUMBER}`).expect(200);
    await get(`/nowhere/${TAX_NUMBER}?token=abc123secret`).expect(404);

    const route = { method: 'GET', route: '/companies/:edrpou', status: '200' };
    expect(await value('http_requests_total', route)).toBe(1);
    expect(
      await value('http_requests_total', {
        route: 'unmatched',
        status: '404',
      }),
    ).toBe(1);
    expect(await scrape()).not.toMatch(
      new RegExp(`${TAX_NUMBER}|abc123secret|nowhere`),
    );
  });

  it('counts a body the parser rejects as unmatched', async () => {
    await request(app.getHttpServer())
      .post(`/companies/${CODE}`)
      .set('Content-Type', 'application/json')
      .send('{')
      .expect(400);

    expect(
      await value('http_requests_total', {
        method: 'POST',
        route: 'unmatched',
        status: '400',
      }),
    ).toBe(1);
  });

  /** Sends a request and drops the connection once the server is working on it. */
  async function abandon(path: string, working: () => boolean) {
    await app.listen(0, '127.0.0.1');
    const client = httpGet(`${await app.getUrl()}${path}`);
    client.on('error', () => undefined);
    while (!working()) await new Promise((resolve) => setImmediate(resolve));
    client.destroy();
  }

  async function until(check: () => Promise<boolean> | boolean) {
    for (let i = 0; i < 1000 && !(await check()); i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  it('counts a request the client gave up on as aborted', async () => {
    let answer = () => {};
    source.mockReturnValue(
      new Promise((resolve) => {
        answer = () => resolve(httpFailure(403));
      }),
    );
    const aborted = () =>
      value('http_requests_total', {
        route: '/companies/:edrpou',
        status: 'aborted',
      });

    await abandon(`/companies/${CODE}`, () => source.mock.calls.length > 0);
    await until(async () => (await aborted()) === 1);
    answer();

    expect(await aborted()).toBe(1);
  });

  it('logs a probe the client gave up on', async () => {
    let answer = () => {};
    query.mockReturnValue(
      new Promise<void>((resolve) => (answer = () => resolve())),
    );

    await abandon('/health/ready', () => query.mock.calls.length > 0);
    await until(() => output.includes('request aborted'));
    answer();

    expect(output).toContain('"url":"/health/ready"');
    expect(output).toContain('request aborted');
  });

  it('keeps successful probes out of the log', async () => {
    for (const path of ['/health', '/health/live', '/health/ready?x=1']) {
      await get(path).expect(200);
    }
    await get('/metrics').expect(200);

    expect(output).toBe('');
  });

  it('logs a failed probe', async () => {
    query.mockRejectedValue(new Error('down'));

    await get('/health/ready').expect(503);

    expect(output).toContain('"url":"/health/ready"');
  });
});
