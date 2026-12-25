import {
  Controller,
  Get,
  type INestApplication,
  Logger,
  Param,
} from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { ServiceStart } from '../alerts/service-start.js';
import { Heartbeat } from '../alerts/heartbeat.js';
import { OutboxSender } from '../alerts/outbox-sender.js';
import { SourceStateService } from '../alerts/source-state.service.js';
import { CompaniesModule } from '../companies/companies.module.js';
import { CompanyRecorder } from '../companies/company-recorder.js';
import { parseEnv } from '../config/env.js';
import {
  COMPANY_PROVIDERS,
  type CompanyDataProvider,
} from '../providers/provider.interface.js';
import {
  LOG_DESTINATION,
  LoggingModule,
  setUpLogging,
} from './logging.module.js';

// Every value here is invented.
const PERSONAL = [
  '1234567890',
  'test.user',
  '123-45-67',
  'hunter2',
  'abc123secret',
];
const MESSAGE =
  'rejected 1234567890, test.user@example.com, +38 (050) 123-45-67 ' +
  'at postgresql://user:hunter2@db/x?token=abc123secret';

@Controller('probe')
class ProbeController {
  private readonly logger = new Logger(ProbeController.name);

  @Get(':value')
  probe(@Param('value') value: string) {
    this.logger.log(`probing ${value}`);
    this.logger.warn({ msg: 'structured', password: 'hunter2' });
    return {};
  }

  @Get('crash/now')
  crash(): never {
    throw new Error(MESSAGE);
  }
}

const broken: CompanyDataProvider = {
  name: 'broken',
  categories: ['name'],
  ttl: { freshSec: 1, staleSec: 1 },
  role: 'primary',
  fetch: () => Promise.reject(new Error(MESSAGE)),
};

interface Entry {
  msg?: unknown;
  reqId?: string;
  context?: string;
  req?: object;
  res?: object;
  err?: { message: string };
  error?: { message: string; stack: string };
}

describe('logging', () => {
  let app: INestApplication<App>;
  let output = '';

  const entries = () =>
    output
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Entry);
  const get = (path: string) => request(app.getHttpServer()).get(path);

  // One application for the whole file: nestjs-pino keeps one root logger.
  beforeAll(async () => {
    process.env['DATABASE_URL'] = 'postgresql://u:p@localhost:5432/db';
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          validate: (raw) =>
            parseEnv(raw as Record<string, string | undefined>),
        }),
        LoggingModule,
        CompaniesModule,
      ],
      controllers: [ProbeController],
    })
      .overrideProvider(LOG_DESTINATION)
      .useValue({ write: (line: string) => (output += line) })
      .overrideProvider(COMPANY_PROVIDERS)
      .useValue([broken])
      .overrideProvider(CompanyRecorder)
      .useValue({})
      // Its store needs the database, and no source is built here.
      .overrideProvider(SourceStateService)
      .useValue({})
      .overrideProvider(ServiceStart)
      .useValue({})
      .overrideProvider(OutboxSender)
      .useValue({})
      .overrideProvider(Heartbeat)
      .useValue({})
      .compile();

    app = moduleRef.createNestApplication();
    setUpLogging(app);
    SwaggerModule.setup('docs', app, () =>
      SwaggerModule.createDocument(app, new DocumentBuilder().build()),
    );
    await app.init();
  });

  beforeEach(() => {
    output = '';
  });

  afterAll(async () => {
    await app.close();
    Logger.overrideLogger(false);
  });

  it('gives every record of a request the id returned to the client', async () => {
    const response = await get('/probe/hello').expect(200);

    const id = response.headers['x-request-id'];
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(entries().map((e) => e.msg)).toEqual([
      'probing hello',
      { msg: 'structured', password: '***' },
      'request completed',
    ]);
    expect(entries().map((e) => e.reqId)).toEqual([id, id, id]);
    expect(entries()[0]?.context).toBe('ProbeController');
  });

  it('keeps a UUID sent by the client', async () => {
    const id = '00000000-0000-4000-8000-123456789012';

    const response = await get('/probe/a').set('X-Request-Id', id);

    expect(response.headers['x-request-id']).toBe(id);
    expect(entries().map((e) => e.reqId)).toEqual([id, id, id]);
  });

  it.each(['1234567890', 'x" injected', 'a'.repeat(200)])(
    'replaces the unsafe request id %s',
    async (sent) => {
      const response = await get('/probe/a').set('X-Request-Id', sent);

      expect(response.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(output).not.toContain(sent);
    },
  );

  const completed = () =>
    entries().filter((e) => e.msg === 'request completed');
  const post = (type: string, body: string) =>
    request(app.getHttpServer())
      .post('/probe/a')
      .set('Content-Type', type)
      .send(body);

  // Answered before a route is reached: body parser, router and Swagger.
  it.each([
    ['broken JSON', () => post('application/json', '{"e": a@b.com'), 400],
    ['an unknown charset', () => post('application/json;charset=x', '{}'), 415],
    ['broken encoding', () => get('/probe/%E0%A4%A-1234567890'), 400],
    ['the API description', () => get('/docs-json'), 200],
  ])('logs exactly one record for %s', async (_, send, status) => {
    const response = await send().expect(status);

    expect(completed()).toHaveLength(1);
    expect(completed()[0]?.reqId).toBe(response.headers['x-request-id']);
    expect(completed()[0]?.res).toEqual({ statusCode: status });
    expect(output).not.toMatch(/a@b\.com|1234567890/);
  });

  it('logs only method, url and status, never headers', async () => {
    await get('/probe/a')
      .set('Authorization', 'Bearer abc123secret')
      .set('Cookie', 'session=hunter2');

    const completed = entries().at(-1);
    expect(completed?.req).toEqual({ method: 'GET', url: '/probe/a' });
    expect(completed?.res).toEqual({ statusCode: 200 });
    expect(output).not.toMatch(/abc123secret|hunter2|headers/);
  });

  it.each([
    ['/companies/1234567890', 502],
    ['/probe/test.user%40example.com', 200],
    ['/probe/a?phone=%2B38%20(050)%20123-45-67&token=abc123secret', 200],
    ['/nowhere/1234567890?password=hunter2', 404],
    ['/companies/test.user%40example.com', 400],
  ])('keeps personal data of %s out of the log', async (path, status) => {
    await get(path).expect(status);

    expect(entries().at(-1)?.res).toEqual({ statusCode: status });
    for (const value of PERSONAL) expect(output).not.toContain(value);
  });

  it('keeps an 8-digit company code visible', async () => {
    await get('/companies/12345678').expect(502);

    expect(output).toContain('/companies/12345678');
  });

  it('logs a rejected provider with its error masked', async () => {
    await get('/companies/12345678').expect(502);

    const failure = entries().find((e) => e.context === 'CompaniesService');
    expect(failure?.msg).toBe('Provider "broken" rejected');
    expect(failure?.error?.message).toContain('rejected ***');
    expect(failure?.error?.stack).toContain('logging.spec');
    for (const value of PERSONAL) expect(output).not.toContain(value);
  });

  it('logs an unexpected exception with its error masked', async () => {
    await get('/probe/crash/now').expect(500);

    expect(output).toContain('rejected ***');
    for (const value of PERSONAL) expect(output).not.toContain(value);
  });
});
