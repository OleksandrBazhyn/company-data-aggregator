import { jest } from '@jest/globals';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { ServiceStart } from '../src/alerts/service-start.js';
import { SourceStateService } from '../src/alerts/source-state.service.js';
import { AppModule } from '../src/app.module.js';
import { verifyAccessToken } from '../src/auth/access-token.js';
import {
  type GoogleIdentity,
  GoogleTokenVerifier,
} from '../src/auth/google-verifier.js';
import { parseEnv } from '../src/config/env.js';
import {
  LOG_DESTINATION,
  setUpLogging,
} from '../src/logging/logging.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { TEST_JWT_SECRET } from './auth.js';
import { memorySourceState } from './memory-source-state.js';

// Every value here is invented; the domain is of this suite alone.
const DOMAIN = 'e2e-sign-in.example';

const person = (
  id: string,
  changes: Partial<GoogleIdentity> = {},
): GoogleIdentity => ({
  sub: `e2e-sign-in-${id}`,
  email: `${id}.person@${DOMAIN}`,
  hostedDomain: DOMAIN,
  name: `Invented ${id}`,
  ...changes,
});

describe('Google sign-in (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let output = '';
  const verify = jest.fn<GoogleTokenVerifier['verify']>();

  beforeAll(async () => {
    const env = {
      ...parseEnv(process.env),
      JWT_SECRET: TEST_JWT_SECRET,
      AUTH_DISABLED: false,
      GOOGLE_CLIENT_ID: 'invented-client.apps.googleusercontent.com',
      GOOGLE_ALLOWED_DOMAIN: DOMAIN,
      PROVIDERS: ['mock'],
    };
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ConfigService)
      .useValue({ get: (key: keyof typeof env) => env[key] })
      .overrideProvider(GoogleTokenVerifier)
      .useValue({ verify })
      .overrideProvider(SourceStateService)
      .useFactory(memorySourceState)
      .overrideProvider(ServiceStart)
      .useValue({})
      .overrideProvider(LOG_DESTINATION)
      .useValue({ write: (line: string) => (output += line) })
      .compile();
    app = moduleRef.createNestApplication();
    setUpLogging(app);
    await app.init();
    prisma = app.get(PrismaService);
  });

  const clean = () =>
    prisma.user.deleteMany({
      where: {
        OR: [
          { email: { endsWith: `@${DOMAIN}` } },
          {
            accounts: {
              some: { providerAccountId: { startsWith: 'e2e-sign-in-' } },
            },
          },
        ],
      },
    });

  beforeEach(async () => {
    await clean();
    verify.mockReset();
  });

  afterAll(async () => {
    await clean();
    await app.close();
  });

  const signIn = (identity: GoogleIdentity) => {
    verify.mockResolvedValueOnce(identity);
    return request(app.getHttpServer())
      .post('/auth/google')
      .set('X-Requested-With', 'e2e')
      .send({ idToken: 'invented-id-token' });
  };
  const me = (accessToken: string) =>
    request(app.getHttpServer())
      .get('/auth/me')
      .set('Authorization', `Bearer ${accessToken}`);
  const stored = () =>
    prisma.user.findMany({
      where: { email: { endsWith: `@${DOMAIN}` } },
      include: { accounts: true },
      orderBy: { email: 'asc' },
    });
  const body = (response: { body: unknown }) =>
    response.body as {
      accessToken: string;
      user: { id: string; email: string; name: string | null; role: string };
    };

  it('is described for Swagger', () => {
    const { paths, components } = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().build(),
    );

    expect(Object.keys(paths)).toEqual(
      expect.arrayContaining([
        '/auth/google',
        '/auth/refresh',
        '/auth/logout',
        '/auth/me',
      ]),
    );
    expect(Object.keys(components?.schemas ?? {})).toEqual(
      expect.arrayContaining(['GoogleSignInDto', 'SignedInDto', 'ProfileDto']),
    );
  });

  it('creates a user with the role USER at the first sign-in', async () => {
    const response = await signIn(
      person('new', { email: `New.Person@${DOMAIN}` }),
    ).expect(200);

    const { accessToken, user } = body(response);
    expect(user).toEqual({
      id: user.id,
      email: `new.person@${DOMAIN}`,
      name: 'Invented new',
      role: 'USER',
    });
    expect(verifyAccessToken(TEST_JWT_SECRET, accessToken)).toEqual({
      id: user.id,
      role: 'USER',
    });
    expect(await stored()).toMatchObject([
      {
        id: user.id,
        emailVerifiedAt: expect.any(Date),
        accounts: [
          {
            provider: 'GOOGLE',
            providerAccountId: 'e2e-sign-in-new',
            passwordHash: null,
          },
        ],
      },
    ]);
    await me(accessToken).expect(200, user);
  });

  it('finds the same user at the next sign-in', async () => {
    const first = body(await signIn(person('again')).expect(200));

    const second = body(await signIn(person('again')).expect(200));

    expect(second.user).toEqual(first.user);
    expect(await stored()).toHaveLength(1);
  });

  /** Sign-ins which all reach the database at the same moment. */
  async function signInTogether(identity: GoogleIdentity, count: number) {
    let arrived = 0;
    let release = () => {};
    const all = new Promise<void>((resolve) => (release = resolve));
    verify.mockImplementation(async () => {
      if (++arrived === count) release();
      await all;
      return identity;
    });
    return Promise.all(
      Array.from({ length: count }, () =>
        request(app.getHttpServer())
          .post('/auth/google')
          .set('X-Requested-With', 'e2e')
          .send({ idToken: 'invented-id-token' }),
      ),
    );
  }

  it('makes one user of parallel first sign-ins', async () => {
    const responses = await signInTogether(person('parallel'), 8);

    expect(responses.map((r) => r.status)).toEqual(Array(8).fill(200));
    expect(new Set(responses.map((r) => body(r).user.id)).size).toBe(1);
    expect(await stored()).toHaveLength(1);
  });

  it('links a user an administrator has made, and keeps the role', async () => {
    const made = await prisma.user.create({
      data: { email: `made.person@${DOMAIN}`, role: 'ADMIN' },
    });

    const responses = await signInTogether(person('made'), 4);

    expect(responses.map((r) => r.status)).toEqual(Array(4).fill(200));
    expect(body(responses[0]!).user).toMatchObject({
      id: made.id,
      role: 'ADMIN',
      name: 'Invented made',
    });
    expect(await stored()).toMatchObject([
      {
        emailVerifiedAt: expect.any(Date),
        accounts: [{ providerAccountId: 'e2e-sign-in-made' }],
      },
    ]);
  });

  it('does not give a user to another Google account with the email', async () => {
    await signIn(person('owner')).expect(200);

    await signIn(person('owner', { sub: 'e2e-sign-in-intruder' })).expect(403);

    expect(await stored()).toMatchObject([
      { accounts: [{ providerAccountId: 'e2e-sign-in-owner' }] },
    ]);
  });

  it('follows the email of the Google account', async () => {
    const before = body(await signIn(person('moving')).expect(200));
    const email = `moved.person@${DOMAIN}`;

    const after = body(await signIn(person('moving', { email })).expect(200));

    expect(after.user).toMatchObject({ id: before.user.id, email });
    expect(await stored()).toMatchObject([{ id: before.user.id, email }]);
  });

  it('keeps the old email when another user has the new one', async () => {
    const taken = body(await signIn(person('holder')).expect(200));
    const mover = body(await signIn(person('mover')).expect(200));

    const after = body(
      await signIn(person('mover', { email: taken.user.email })).expect(200),
    );

    expect(after.user).toEqual(mover.user);
    expect(await stored()).toMatchObject([
      { id: taken.user.id },
      { id: mover.user.id, email: mover.user.email },
    ]);
  });

  it('lets no disabled user in, also with a token from before', async () => {
    const { accessToken, user } = body(
      await signIn(person('disabled')).expect(200),
    );
    await prisma.user.update({
      where: { id: user.id },
      data: { isActive: false },
    });

    await signIn(person('disabled')).expect(403);
    await me(accessToken).expect(403);
  });

  it('does not link a disabled user', async () => {
    await prisma.user.create({
      data: { email: `off.person@${DOMAIN}`, isActive: false },
    });

    await signIn(person('off')).expect(403);

    expect(await stored()).toMatchObject([{ accounts: [] }]);
  });

  it('has nothing to say about a user who is gone', async () => {
    const { accessToken, user } = body(
      await signIn(person('gone')).expect(200),
    );
    await prisma.user.delete({ where: { id: user.id } });

    await me(accessToken).expect(403);
  });

  it('writes nobody of another domain', async () => {
    await signIn(person('outside', { hostedDomain: 'other.example' })).expect(
      403,
    );
    await signIn(person('private', { hostedDomain: undefined })).expect(403);

    expect(await stored()).toEqual([]);
  });

  it('keeps tokens, emails and names out of the log', async () => {
    output = '';
    const { accessToken } = body(await signIn(person('quiet')).expect(200));
    await signIn(person('quiet', { sub: 'e2e-sign-in-other' })).expect(403);
    await signIn(person('loud')).expect(200);
    await signIn(person('quiet', { email: `loud.person@${DOMAIN}` })).expect(
      200,
    );
    await me(accessToken).expect(200);

    expect(output).toContain('/auth/google');
    for (const value of [
      accessToken,
      'invented-id-token',
      DOMAIN,
      'Invented',
    ]) {
      expect(output).not.toContain(value);
    }
  });
});
