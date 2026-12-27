import { jest } from '@jest/globals';
import { type INestApplication, Logger } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { parseEnv } from '../config/env.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { signAccessToken } from './access-token.js';
import { AuthModule } from './auth.module.js';
import { type GoogleIdentity, GoogleTokenVerifier } from './google-verifier.js';
import { SignInModule } from './sign-in.module.js';

// Every value here is invented.
const SECRET = 'invented-jwt-secret-of-the-unit-test';
const CLIENT_ID = 'invented-client.apps.googleusercontent.com';
const CONFIGURED = {
  JWT_SECRET: SECRET,
  GOOGLE_CLIENT_ID: CLIENT_ID,
  GOOGLE_ALLOWED_DOMAIN: 'org.example',
};
const identity: GoogleIdentity = {
  sub: 'invented-sub-1',
  email: 'some.one@org.example',
  hostedDomain: 'org.example',
  name: 'Some One',
};

/** Which the database is not to be asked anything. */
const untouched = {};

describe('sign-in without the database', () => {
  let app: INestApplication<App> | undefined;
  const verify = jest.fn<GoogleTokenVerifier['verify']>();

  async function start(
    variables: Record<string, string> = CONFIGURED,
    prisma: object = untouched,
  ) {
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
        {
          global: true,
          module: class PrismaStubModule {},
          providers: [{ provide: PrismaService, useValue: prisma }],
          exports: [PrismaService],
        },
        SignInModule,
      ],
    })
      .overrideProvider(GoogleTokenVerifier)
      .useValue({ verify })
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
  }

  const post = (path: string) =>
    request(app!.getHttpServer()).post(path).set('X-Requested-With', 'unit');
  const signIn = (body: object = { idToken: 'invented-id-token' }) =>
    post('/auth/google').send(body);
  const withToken = (path: string) =>
    post(path).set('Cookie', `__Host-refresh=${'t'.repeat(43)}`);
  const me = (token?: string) => {
    const pending = request(app!.getHttpServer()).get('/auth/me');
    return token ? pending.set('Authorization', `Bearer ${token}`) : pending;
  };

  beforeEach(() => {
    verify.mockReset();
    verify.mockResolvedValue(identity);
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    jest.restoreAllMocks();
  });

  it('asks for the client which is configured', async () => {
    verify.mockResolvedValue(undefined);
    await start();

    await signIn().expect(401);

    expect(verify.mock.calls).toEqual([['invented-id-token', CLIENT_ID]]);
  });

  it.each([
    ['no domain', undefined],
    ['another domain', 'other.example'],
    ['a subdomain', 'sub.org.example'],
  ])('refuses an account with %s', async (_, hostedDomain) => {
    verify.mockResolvedValue({ ...identity, hostedDomain });
    await start();

    await signIn().expect(403);
  });

  it.each([
    ['no token', {}],
    ['an empty token', { idToken: '' }],
    ['a token which is not text', { idToken: 1 }],
    ['a token too long', { idToken: 'x'.repeat(10_000) }],
  ])('refuses a body with %s', async (_, body) => {
    await start();

    await signIn(body).expect(400);

    expect(verify).not.toHaveBeenCalled();
  });

  it.each([
    ['Google', { JWT_SECRET: SECRET }],
    [
      'the secret of the tokens',
      {
        GOOGLE_CLIENT_ID: CLIENT_ID,
        GOOGLE_ALLOWED_DOMAIN: 'org.example',
      },
    ],
  ])('says that it is off without %s', async (_, variables) => {
    await start(variables);

    const response = await signIn().expect(503);

    expect(response.body).toMatchObject({
      message: 'Google sign-in is not configured',
    });
    expect(verify).not.toHaveBeenCalled();
  });

  it('says so when Google cannot be asked, without the token', async () => {
    const error = jest.spyOn(Logger.prototype, 'error');
    verify.mockRejectedValue(new Error('offline'));
    await start();

    await signIn().expect(503);

    expect(JSON.stringify(error.mock.calls)).not.toContain('invented-id-token');
  });

  it('keeps what the database says out of the answer and the log', async () => {
    const error = jest.spyOn(Logger.prototype, 'error');
    const failing = () => Promise.reject(new Error(identity.email));
    await start(CONFIGURED, {
      account: { findUnique: failing },
      user: { findUnique: failing },
    });

    const response = await signIn().expect(503);
    await me(signAccessToken(SECRET, { id: 'u', role: 'USER' })).expect(503);

    expect(JSON.stringify(response.body)).not.toContain(identity.email);
    expect(error).toHaveBeenCalled();
    expect(JSON.stringify(error.mock.calls)).not.toContain(identity.email);
  });

  it.each([
    ['no cookie', undefined],
    ['another cookie', 'refresh=abc'],
    ['a value which is no token', '__Host-refresh=abc'],
  ])('asks the database nothing about %s', async (_, cookie) => {
    await start();
    const set = (path: string) =>
      cookie ? post(path).set('Cookie', cookie) : post(path);

    await set('/auth/refresh').expect(401);
    await set('/auth/logout').expect(204);
  });

  it.each(['/auth/refresh', '/auth/logout'])(
    'keeps the cookie when the database is down at %s',
    async (path) => {
      const error = jest.spyOn(Logger.prototype, 'error');
      const failing = () => Promise.reject(new Error(identity.email));
      await start(CONFIGURED, { session: { findUnique: failing } });

      const response = await withToken(path).expect(503);

      expect(response.headers['set-cookie']).toBeUndefined();
      expect(JSON.stringify(error.mock.calls)).not.toContain(identity.email);
    },
  );

  it('cannot refresh without the secret of the tokens', async () => {
    await start({});

    const response = await withToken('/auth/refresh').expect(503);

    expect(response.headers['set-cookie']).toBeUndefined();
  });

  it('tells nothing about the user without a token', async () => {
    await start();

    await me().expect(401);
  });

  it('has no user to tell about with AUTH_DISABLED', async () => {
    await start({ ...CONFIGURED, AUTH_DISABLED: 'true' });

    await me().expect(401);
  });
});
