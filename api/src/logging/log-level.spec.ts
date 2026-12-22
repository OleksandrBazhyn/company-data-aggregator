import {
  Controller,
  Get,
  type INestApplication,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { parseEnv } from '../config/env.js';
import {
  LOG_DESTINATION,
  LoggingModule,
  setUpLogging,
} from './logging.module.js';

@Controller('probe')
class ProbeController {
  @Get('ok')
  ok() {
    return {};
  }

  @Get('fail')
  fail(): never {
    throw new InternalServerErrorException();
  }
}

describe('request records at LOG_LEVEL=warn', () => {
  let app: INestApplication<App>;
  let output = '';

  beforeAll(async () => {
    process.env['DATABASE_URL'] = 'postgresql://u:p@localhost:5432/db';
    process.env['LOG_LEVEL'] = 'warn';
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          validate: (raw) =>
            parseEnv(raw as Record<string, string | undefined>),
        }),
        LoggingModule,
      ],
      controllers: [ProbeController],
    })
      .overrideProvider(LOG_DESTINATION)
      .useValue({ write: (line: string) => (output += line) })
      .compile();

    app = moduleRef.createNestApplication();
    setUpLogging(app);
    await app.init();
    output = '';
  });

  afterAll(async () => {
    delete process.env['LOG_LEVEL'];
    await app.close();
    Logger.overrideLogger(false);
  });

  it('keeps the record of a 5xx as an error and drops the rest', async () => {
    await request(app.getHttpServer()).get('/probe/ok').expect(200);
    await request(app.getHttpServer()).get('/nowhere').expect(404);
    await request(app.getHttpServer()).get('/probe/fail').expect(500);

    const records = output
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as object);
    expect(records).toEqual([
      expect.objectContaining({ level: 50, res: { statusCode: 500 } }),
    ]);
  });
});
