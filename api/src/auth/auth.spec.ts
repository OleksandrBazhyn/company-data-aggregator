import { jest } from '@jest/globals';
import {
  Controller,
  Get,
  type INestApplication,
  Logger,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { parseEnv } from '../config/env.js';
import { signAccessToken } from './access-token.js';
import { AuthModule } from './auth.module.js';
import { MetricsTokenGuard } from './metrics-token.guard.js';
import { Public } from './public.decorator.js';

const SECRET = 'invented-jwt-secret-of-the-unit-test';
const METRICS = 'invented-metrics-token';
const USER = { id: 'user-1', role: 'USER' } as const;

@Controller()
class ProbeController {
  @Get('closed')
  closed(@Req() req: { user?: unknown }) {
    return { user: req.user ?? null };
  }

  @Public()
  @Get('open')
  open() {
    return {};
  }

  @Public()
  @UseGuards(MetricsTokenGuard)
  @Get('scrape')
  scrape() {
    return {};
  }
}

const jwt = new JwtService();
const now = () => Math.floor(Date.now() / 1000);

/** A token signed by hand, to be wrong in one way at a time. */
const forge = (
  claims: object,
  options: { secret?: string; algorithm?: 'HS256' | 'HS512' } = {},
) => jwt.sign(claims, { secret: SECRET, algorithm: 'HS256', ...options });

const claims = () => ({
  sub: USER.id,
  role: USER.role,
  iat: now(),
  exp: now() + 60,
});

describe('authentication', () => {
  let app: INestApplication<App> | undefined;

  async function start(variables: Record<string, string> = {}) {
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
              NODE_ENV: 'test',
              ...variables,
            }),
        }),
        AuthModule,
      ],
      controllers: [ProbeController],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  }

  const get = (path: string, authorization?: string) => {
    const pending = request(app!.getHttpServer()).get(path);
    return authorization
      ? pending.set('Authorization', authorization)
      : pending;
  };

  afterEach(async () => {
    await app?.close();
    app = undefined;
    jest.restoreAllMocks();
  });

  describe('with a secret', () => {
    beforeEach(() => start({ JWT_SECRET: SECRET, METRICS_TOKEN: METRICS }));

    it('closes a route which nothing opened', async () => {
      await get('/closed').expect(401);
    });

    it('gives the request the user of the token', async () => {
      const token = signAccessToken(SECRET, USER);

      const response = await get('/closed', `Bearer ${token}`).expect(200);

      expect(response.body).toEqual({ user: USER });
    });

    it('issues a token which lives 15 minutes', () => {
      const { iat, exp } = jwt.decode<{ iat: number; exp: number }>(
        signAccessToken(SECRET, USER),
      );

      expect(exp - iat).toBe(900);
    });

    it.each<[string, () => string]>([
      ['is expired', () => forge({ ...claims(), exp: now() - 1 })],
      ['has no expiry', () => forge({ sub: USER.id, role: USER.role })],
      [
        'is older than an access token may be',
        () => forge({ ...claims(), iat: now() - 901, exp: now() + 3600 }),
      ],
      ['uses another algorithm', () => forge(claims(), { algorithm: 'HS512' })],
      [
        'is not signed',
        () => jwt.sign(claims(), { secret: '', algorithm: 'none' }),
      ],
      [
        'is signed with another secret',
        () => forge(claims(), { secret: 'another-secret-another-secret-123' }),
      ],
      ['names no user', () => forge({ ...claims(), sub: undefined })],
      ['names an unknown role', () => forge({ ...claims(), role: 'ROOT' })],
      ['is not a token', () => 'nonsense'],
    ])('refuses a token which %s', async (_, token) => {
      await get('/closed', `Bearer ${token()}`).expect(401);
    });

    it('takes a token only as a bearer', async () => {
      const token = signAccessToken(SECRET, USER);

      await get('/closed', token).expect(401);
      await get('/closed', `Basic ${token}`).expect(401);
    });

    it('leaves open what is marked so', async () => {
      await get('/open').expect(200);
    });

    it('takes only the metrics token for the metrics', async () => {
      await get('/scrape').expect(401);
      await get('/scrape', `Bearer ${METRICS}x`).expect(401);
      await get('/scrape', `Bearer ${signAccessToken(SECRET, USER)}`).expect(
        401,
      );
      await get('/scrape', `Bearer ${METRICS}`).expect(200);
    });

    it('does not take the metrics token for anything else', async () => {
      await get('/closed', `Bearer ${METRICS}`).expect(401);
    });
  });

  it('lets nobody in without a secret, and says so once', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn');
    await start();

    await get('/closed', `Bearer ${signAccessToken(SECRET, USER)}`).expect(401);
    await get('/closed').expect(401);
    await get('/open').expect(200);
    await get('/scrape', `Bearer ${METRICS}`).expect(401);

    expect(warn.mock.calls).toEqual([
      ['JWT_SECRET is not set: every protected request gets 401'],
    ]);
  });

  it('checks nothing with AUTH_DISABLED', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn');
    await start({ AUTH_DISABLED: 'true' });

    await get('/closed').expect(200);
    await get('/scrape').expect(200);

    expect(warn.mock.calls).toEqual([
      ['AUTH_DISABLED: requests are not authenticated'],
    ]);
  });
});
