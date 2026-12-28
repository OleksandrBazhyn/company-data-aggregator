import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ServiceStart } from '../src/alerts/service-start.js';
import { SourceStateService } from '../src/alerts/source-state.service.js';
import { AppModule } from '../src/app.module.js';
import {
  accessTokenKey,
  signAccessToken,
  verifyAccessToken,
} from '../src/auth/access-token.js';
import { GoogleTokenVerifier } from '../src/auth/google-verifier.js';
import { SESSION_TTL_MS } from '../src/auth/refresh-cookie.js';
import { type Env, parseEnv } from '../src/config/env.js';
import { setUpApp } from '../src/http/set-up-app.js';
import { LOG_DESTINATION } from '../src/logging/logging.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { TEST_JWT_SECRET } from './auth.js';
import { memorySourceState } from './memory-source-state.js';

// Every value here is invented; the domain is of this suite alone.
const DOMAIN = 'e2e-demo.example';

describe('demo sign-in (e2e)', () => {
  let app: NestExpressApplication | undefined;
  let prisma: PrismaService;
  const verify = jest.fn<GoogleTokenVerifier['verify']>();
  const made: string[] = [];

  async function start(changes: Partial<Env> = {}) {
    const env: Env = {
      ...parseEnv(process.env),
      NODE_ENV: 'test',
      AUTH_DISABLED: false,
      AUTH_DEMO_LOGIN: true,
      JWT_SECRET: TEST_JWT_SECRET,
      GOOGLE_CLIENT_ID: 'invented-client.apps.googleusercontent.com',
      GOOGLE_ALLOWED_DOMAIN: DOMAIN,
      PROVIDERS: ['mock'],
      PLUGINS: [],
      RATE_LIMIT: 100,
      TRUST_PROXY: 1,
      CORS_ORIGINS: [],
      ...changes,
    };
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ConfigService)
      .useValue({ get: (key: keyof Env) => env[key] })
      .overrideProvider(GoogleTokenVerifier)
      .useValue({ verify })
      .overrideProvider(SourceStateService)
      .useFactory(memorySourceState)
      .overrideProvider(ServiceStart)
      .useValue({})
      .overrideProvider(LOG_DESTINATION)
      .useValue({ write: () => {} })
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setUpApp(app);
    await app.init();
    prisma = app.get(PrismaService);
  }

  let client = 0;
  // Each call is another address, so that the limit of one does not stop it.
  const address = () => `10.0.${++client >> 8}.${client & 255}`;
  const http = () => request(app!.getHttpServer());

  interface Body {
    accessToken: string;
    user: { id: string; email: string; name: string | null; role: string };
  }

  async function signIn(cookie?: string, from = address()) {
    const pending = http()
      .post('/auth/demo')
      .set('X-Requested-With', 'e2e')
      .set('X-Forwarded-For', from);
    const response = await (cookie ? pending.set('Cookie', cookie) : pending);
    expect(response.status).toBe(200);
    const body = response.body as Body;
    made.push(body.user.id);
    const [set] = response.get('Set-Cookie')!;
    return { ...body, cookie: set.split(';')[0], set };
  }

  const bearer = (token: string) => `Bearer ${token}`;
  const refresh = (cookie: string) =>
    http()
      .post('/auth/refresh')
      .set('X-Requested-With', 'e2e')
      .set('Cookie', cookie);
  const stored = (id: string) => prisma.user.findUnique({ where: { id } });

  const clean = async () => {
    await prisma.user.deleteMany({
      where: {
        OR: [{ id: { in: made } }, { email: { endsWith: `@${DOMAIN}` } }],
      },
    });
    made.length = 0;
  };

  afterEach(async () => {
    if (app) {
      await clean();
      await app.close();
    }
    app = undefined;
    verify.mockReset();
  });

  it('does not exist unless it is on', async () => {
    await start({ AUTH_DEMO_LOGIN: false });
    const before = await prisma.user.count();

    await http().post('/auth/demo').expect(404);
    await http().post('/auth/demo').set('X-Requested-With', 'e2e').expect(404);

    expect(await prisma.user.count()).toBe(before);
    await http()
      .get('/auth/methods')
      .expect(200, { demo: false, maxBulkCodes: 500 });
  });

  it('is announced to a caller without a token', async () => {
    await start();

    await http()
      .get('/auth/methods')
      .expect(200, { demo: true, maxBulkCodes: 50 });
  });

  it('asks for the header of the cookie routes', async () => {
    await start();

    await http().post('/auth/demo').expect(403);
  });

  it('gives an ordinary session of a user of its own', async () => {
    await start();

    const { accessToken, user, cookie, set } = await signIn();

    expect(user).toEqual({
      id: user.id,
      email: expect.stringMatching(/^[0-9a-f-]{36}@demo\.invalid$/),
      name: 'Демо-користувач',
      role: 'USER',
    });
    const key = accessTokenKey(TEST_JWT_SECRET, true);
    expect(verifyAccessToken(key, accessToken)).toEqual({
      id: user.id,
      role: 'USER',
    });
    // Another deployment with the same secret, which is not a demo.
    expect(verifyAccessToken(TEST_JWT_SECRET, accessToken)).toBeUndefined();
    expect(set).toMatch(/^__Host-refresh=.+HttpOnly; Secure; SameSite=Strict/);
    await http()
      .get('/auth/me')
      .set('Authorization', bearer(accessToken))
      .expect(200, user);
    await refresh(cookie).expect(200);
    expect(await prisma.account.count({ where: { userId: user.id } })).toBe(0);
  });

  it('keeps the visitors apart', async () => {
    await start();
    const first = await signIn();
    const second = await signIn();
    expect(second.user.id).not.toBe(first.user.id);

    const job = await http()
      .post('/bulk')
      .set('Authorization', bearer(first.accessToken))
      .send({ codes: ['12345678'] })
      .expect(202);

    const { id } = job.body as { id: string };
    await http()
      .get(`/bulk/${id}`)
      .set('Authorization', bearer(second.accessToken))
      .expect(404);
    await http()
      .get('/bulk')
      .set('Authorization', bearer(second.accessToken))
      .expect(200, []);

    // A used token coming back ends the sessions of its visitor alone.
    const next = await refresh(first.cookie).expect(200);
    await refresh(next.get('Set-Cookie')![0].split(';')[0]).expect(200);
    await refresh(first.cookie).expect(401);
    await refresh(second.cookie).expect(200);
    await http()
      .delete(`/bulk/${id}`)
      .set('Authorization', bearer(first.accessToken))
      .expect(204);
  });

  it('removes the demo users whose sessions cannot last any longer', async () => {
    await start();
    const old = await signIn();
    const recent = await signIn();
    const real = await prisma.user.create({
      data: {
        email: `kept@${DOMAIN}`,
        createdAt: new Date(Date.now() - 2 * SESSION_TTL_MS),
      },
    });
    await prisma.user.update({
      where: { id: old.user.id },
      data: { createdAt: new Date(Date.now() - SESSION_TTL_MS - 1000) },
    });
    await prisma.user.update({
      where: { id: recent.user.id },
      data: { createdAt: new Date(Date.now() - SESSION_TTL_MS + 60_000) },
    });

    await signIn();

    expect(await stored(old.user.id)).toBeNull();
    expect(await prisma.session.count({ where: { userId: old.user.id } })).toBe(
      0,
    );
    expect(await stored(recent.user.id)).not.toBeNull();
    expect(await stored(real.id)).not.toBeNull();
  });

  it('never lets a Google account into a demo user', async () => {
    await start();
    const { user } = await signIn();
    verify.mockResolvedValueOnce({
      sub: 'e2e-demo-google',
      email: user.email,
      hostedDomain: DOMAIN,
      name: 'Invented',
    });

    await http()
      .post('/auth/google')
      .set('X-Requested-With', 'e2e')
      .send({ idToken: 'invented-id-token' })
      .expect(403);

    expect(await prisma.account.count({ where: { userId: user.id } })).toBe(0);
  });

  const restart = async (changes: Partial<Env>) => {
    await app!.close();
    app = undefined;
    await start(changes);
  };
  const sessionsOf = (userId: string) =>
    prisma.session.count({ where: { userId } });
  const me = (accessToken: string) =>
    http().get('/auth/me').set('Authorization', bearer(accessToken));

  it('refuses a demo user once the demo is off, and ends the session', async () => {
    await start();
    const visitor = await signIn();

    await restart({ AUTH_DEMO_LOGIN: false });
    await me(visitor.accessToken).expect(401);
    const refused = await refresh(visitor.cookie).expect(403);

    expect(refused.get('Set-Cookie')![0]).toMatch(/^__Host-refresh=;/);
    expect(await sessionsOf(visitor.user.id)).toBe(0);
  });

  it('refuses a demo user who is read with the demo off', async () => {
    await start();
    const visitor = await signIn();

    await restart({ AUTH_DEMO_LOGIN: false });
    // A token which no route gives out, to reach the read of the user.
    await me(
      signAccessToken(TEST_JWT_SECRET, { id: visitor.user.id, role: 'USER' }),
    ).expect(403);

    expect(await sessionsOf(visitor.user.id)).toBe(0);
  });

  it('takes a much shorter bulk list in a demo', async () => {
    await start();
    const { accessToken } = await signIn();
    const post = (count: number) =>
      http()
        .post('/bulk')
        .set('Authorization', bearer(accessToken))
        .send({
          codes: Array.from({ length: count }, (_, i) =>
            String(10_000_000 + i),
          ),
        });

    const refused = await post(51).expect(400);

    expect((refused.body as { message: string }).message).toBe(
      'codes must be a list of 1 to 50 codes',
    );
    const taken = await post(50).expect(202);
    await http()
      .delete(`/bulk/${(taken.body as { id: string }).id}`)
      .set('Authorization', bearer(accessToken))
      .expect(204);
  });

  it('makes only so many users an hour for all addresses together', async () => {
    await start();
    // Refused without the header: none of the cap is used up.
    await http().post('/auth/demo').expect(403);
    for (let i = 0; i < 100; i += 1) await signIn();
    const before = await prisma.user.count();

    const refused = await http()
      .post('/auth/demo')
      .set('X-Requested-With', 'e2e')
      .set('X-Forwarded-For', address())
      .expect(429);

    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(3500);
    expect(await prisma.user.count()).toBe(before);
  });

  it('makes only a few users for one address in an hour', async () => {
    await start();
    const from = address();
    for (let i = 0; i < 10; i += 1) await signIn(undefined, from);

    const refused = await http()
      .post('/auth/demo')
      .set('X-Requested-With', 'e2e')
      .set('X-Forwarded-For', from)
      .expect(429);

    expect(refused.headers['retry-after']).toBe('3600');
    // The other routes have their own count.
    await http().get('/auth/methods').set('X-Forwarded-For', from).expect(200);
  });
});
