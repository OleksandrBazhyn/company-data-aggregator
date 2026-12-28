import { jest } from '@jest/globals';
import {
  Controller,
  Get,
  type INestApplication,
  Logger,
  UseGuards,
} from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { parseEnv } from '../config/env.js';
import { signAccessToken } from './access-token.js';
import { AuthModule } from './auth.module.js';
import { MetricsTokenGuard } from './metrics-token.guard.js';
import { RateLimitBucket } from './rate-limit-bucket.decorator.js';
import { Public } from './public.decorator.js';
import { clientOf } from './rate-limit.guard.js';
import { SkipRateLimit } from './skip-rate-limit.decorator.js';

const SECRET = 'invented-jwt-secret-of-the-unit-test';

@Controller()
class ProbeController {
  @Get('closed')
  closed() {
    return {};
  }

  @Get('other')
  other() {
    return {};
  }

  @Public()
  @RateLimitBucket('metrics')
  @UseGuards(MetricsTokenGuard)
  @Get('scrape')
  scrape() {
    return {};
  }

  @Public()
  @RateLimitBucket('costly', { limit: 2, windowSec: 100 })
  @Get('costly')
  costly() {
    return {};
  }

  @Public()
  @SkipRateLimit()
  @Get('probe')
  probe() {
    return {};
  }
}

describe('clientOf', () => {
  const PEER = '10.0.0.1';

  it.each([
    ['203.0.113.1', '203.0.113.1'],
    ['203.0.113.1:50123', '203.0.113.1'],
    ['::ffff:203.0.113.1', '203.0.113.1'],
    ['0:0:0:0:0:ffff:203.0.113.1', '203.0.113.1'],
    ['::FFFF:cb00:7101', '203.0.113.1'],
    ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2'],
    ['2001:0DB8:0001:0002::9', '2001:db8:1:2'],
    ['[2001:db8:1:2::9]:443', '2001:db8:1:2'],
    ['[2001:db8:1:2::9]', '2001:db8:1:2'],
    ['2001:db8::1', '2001:db8:0:0'],
    ['fe80::1%eth0', 'fe80:0:0:0'],
    ['::1', '0:0:0:0'],
    ['unknown', PEER],
    ['203.0.113.1:port', PEER],
    ['[203.0.113.1', PEER],
    ['', PEER],
  ])('counts %s as %s', (address, client) => {
    expect(clientOf(address, PEER)).toBe(client);
  });
});

describe('rate limit', () => {
  let app: INestApplication<App>;
  let time: number;
  const token = () =>
    `Bearer ${signAccessToken(SECRET, { id: 'user-1', role: 'USER' })}`;

  beforeEach(async () => {
    time = 1_800_000_000_000;
    jest.spyOn(performance, 'now').mockImplementation(() => time);
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          ignoreEnvVars: true,
          skipProcessEnv: true,
          validate: () =>
            parseEnv({
              DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
              JWT_SECRET: SECRET,
              RATE_LIMIT: '3',
              RATE_LIMIT_WINDOW_SEC: '10',
            }),
        }),
        AuthModule,
      ],
      controllers: [ProbeController],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
    jest.restoreAllMocks();
  });

  const get = (path: string, authorization = '') =>
    request(app.getHttpServer()).get(path).set('Authorization', authorization);

  it('refuses a client over the limit until the window has passed', async () => {
    const logged = [
      jest.spyOn(Logger.prototype, 'warn'),
      jest.spyOn(Logger.prototype, 'error'),
    ];
    for (let i = 0; i < 3; i += 1) await get('/closed', token()).expect(200);

    const refused = await get('/closed', token()).expect(429);
    expect(refused.headers['retry-after']).toBe('10');

    time += 4_000;
    const again = await get('/closed', token()).expect(429);
    expect(again.headers['retry-after']).toBe('6');

    time += 6_000;
    await get('/closed', token()).expect(200);
    for (const spy of logged) expect(spy).not.toHaveBeenCalled();
  });

  it('counts requests without a valid token, before refusing them', async () => {
    for (let i = 0; i < 3; i += 1) {
      await get('/closed', `Bearer guess-${i}`).expect(401);
    }

    await get('/closed', 'Bearer guess-4').expect(429);
    await get('/closed', token()).expect(429);
  });

  it('has one count for a client, whatever it asks for', async () => {
    await get('/closed', token()).expect(200);
    await get('/other', token()).expect(200);
    await get('/closed').expect(401);

    await get('/other', token()).expect(429);
  });

  it('counts the metrics apart, and limits them too', async () => {
    for (let i = 0; i < 4; i += 1) await get('/closed', token());

    for (let i = 0; i < 3; i += 1) {
      await get('/scrape', `Bearer guess-${i}`).expect(401);
    }
    await get('/scrape', 'Bearer guess-4').expect(429);
  });

  it('holds a route to a limit and a window of its own', async () => {
    await get('/costly').expect(200);
    await get('/costly').expect(200);
    const refused = await get('/costly').expect(429);
    expect(refused.headers['retry-after']).toBe('100');

    // Past the window of the other routes, within that of this one.
    time += 50_000;
    await get('/costly').expect(429);
    for (let i = 0; i < 3; i += 1) await get('/closed', token()).expect(200);

    time += 50_000;
    await get('/costly').expect(200);
  });

  it('never limits what is marked to be skipped', async () => {
    for (let i = 0; i < 10; i += 1) await get('/probe').expect(200);
  });
});
