import { createHash } from 'node:crypto';
import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ServiceStart } from '../src/alerts/service-start.js';
import { SourceStateService } from '../src/alerts/source-state.service.js';
import { AppModule } from '../src/app.module.js';
import { verifyAccessToken } from '../src/auth/access-token.js';
import {
  type GoogleIdentity,
  GoogleTokenVerifier,
} from '../src/auth/google-verifier.js';
import { parseEnv } from '../src/config/env.js';
import { setUpApp } from '../src/http/set-up-app.js';
import { LOG_DESTINATION } from '../src/logging/logging.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { TEST_JWT_SECRET } from './auth.js';
import { memorySourceState } from './memory-source-state.js';

// Every value here is invented; the domain is of this suite alone.
const DOMAIN = 'e2e-refresh.example';
const ORIGIN = 'https://web.e2e-refresh.example';
const WEEK_SEC = 7 * 24 * 60 * 60;
const CSRF = { 'X-Requested-With': 'e2e' };

const person = (id: string): GoogleIdentity => ({
  sub: `e2e-refresh-${id}`,
  email: `${id}.person@${DOMAIN}`,
  hostedDomain: DOMAIN,
  name: `Invented ${id}`,
});

const hashOf = (token: string) =>
  createHash('sha256').update(token).digest('hex');

interface Answer {
  status: number;
  body: unknown;
  headers: Record<string, unknown>;
}

const cookies = (answer: Answer) =>
  (answer.headers['set-cookie'] as string[] | undefined) ?? [];

/** The refresh token an answer has given. */
function tokenOf(answer: Answer): string {
  const value = /^__Host-refresh=([^;]+);/.exec(cookies(answer)[0] ?? '')?.[1];
  if (!value) throw new Error(`No refresh token in a ${answer.status}`);
  return value;
}

const clears = (answer: Answer) =>
  cookies(answer).some((cookie) =>
    /^__Host-refresh=;.*Expires=Thu, 01 Jan 1970/.test(cookie),
  );

const userOf = (answer: Answer) =>
  (answer.body as { user: { id: string; role: string } }).user;

describe('Refresh tokens (e2e)', () => {
  let app: NestExpressApplication;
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
      CORS_ORIGINS: [ORIGIN],
      RATE_LIMIT: 10_000,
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
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setUpApp(app);
    await app.init();
    prisma = app.get(PrismaService);
  });

  const clean = () =>
    prisma.user.deleteMany({ where: { email: { endsWith: `@${DOMAIN}` } } });

  beforeEach(async () => {
    await clean();
    verify.mockReset();
    output = '';
  });

  afterAll(async () => {
    await clean();
    await app.close();
  });

  const post = (path: string, token?: string) => {
    const pending = request(app.getHttpServer()).post(path).set(CSRF);
    return token
      ? pending.set('Cookie', `other=1; __Host-refresh=${token}`)
      : pending;
  };
  const refresh = (token?: string) => post('/auth/refresh', token);
  const logout = (token?: string) => post('/auth/logout', token);
  /** `token`: the cookie the browser still holds. */
  const signIn = async (id: string, token?: string) => {
    verify.mockResolvedValueOnce(person(id));
    return post('/auth/google', token)
      .send({ idToken: 'invented-id-token' })
      .expect(200);
  };
  const sessionsOf = (userId: string) =>
    prisma.session.findMany({ where: { userId } });
  const change = (
    token: string,
    data: { expiresAt?: Date; createdAt?: Date },
  ) => prisma.session.update({ where: { tokenHash: hashOf(token) }, data });

  /** As if the token had been used that long ago. */
  const age = (token: string, ms = 61_000) =>
    prisma.session.update({
      where: { tokenHash: hashOf(token) },
      data: { revokedAt: new Date(Date.now() - ms) },
    });

  it('gives a refresh token only in a locked down cookie', async () => {
    const before = Date.now();

    const response = await signIn('cookie');

    const token = tokenOf(response);
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    const [cookie] = cookies(response);
    for (const attribute of [
      `Max-Age=${WEEK_SEC}`,
      'Path=/',
      'HttpOnly',
      'Secure',
      'SameSite=Strict',
    ]) {
      expect(cookie!.split('; ')).toContain(attribute);
    }
    expect(cookie).not.toContain('Domain=');
    expect(JSON.stringify(response.body)).not.toContain(token);

    const [session, ...others] = await sessionsOf(userOf(response).id);
    expect(others).toEqual([]);
    expect(session).toMatchObject({
      tokenHash: hashOf(token),
      revokedAt: null,
    });
    const lifetime = session!.expiresAt.getTime() - before;
    expect(lifetime).toBeGreaterThan((WEEK_SEC - 60) * 1000);
    expect(lifetime).toBeLessThan((WEEK_SEC + 60) * 1000);
  });

  it('rotates the token and answers with the user as stored now', async () => {
    const signedIn = await signIn('rotate');
    const { id } = userOf(signedIn);
    await prisma.user.update({ where: { id }, data: { role: 'ADMIN' } });
    await change(tokenOf(signedIn), {
      expiresAt: new Date(Date.now() + 60_000),
    });

    const response = await refresh(tokenOf(signedIn)).expect(200);

    expect(userOf(response)).toMatchObject({ id, role: 'ADMIN' });
    const { accessToken } = response.body as { accessToken: string };
    expect(verifyAccessToken(TEST_JWT_SECRET, accessToken)).toEqual({
      id,
      role: 'ADMIN',
    });
    const token = tokenOf(response);
    expect(token).not.toBe(tokenOf(signedIn));
    const next = await prisma.session.findUniqueOrThrow({
      where: { tokenHash: hashOf(token) },
    });
    expect(next.expiresAt.getTime() - Date.now()).toBeGreaterThan(
      (WEEK_SEC - 60) * 1000,
    );
    await refresh(token).expect(200);
  });

  it('ends a session 30 days after the sign-in, however often used', async () => {
    const day = 24 * 60 * 60 * 1000;
    const signedInAt = new Date(Date.now() - 29 * day);
    const signedIn = await signIn('capped');
    await change(tokenOf(signedIn), { createdAt: signedInAt });

    const first = await refresh(tokenOf(signedIn)).expect(200);
    const second = await refresh(tokenOf(first)).expect(200);

    const stored = await prisma.session.findUniqueOrThrow({
      where: { tokenHash: hashOf(tokenOf(second)) },
    });
    expect(stored.createdAt).toEqual(signedInAt);
    expect(stored.expiresAt).toEqual(new Date(signedInAt.getTime() + 30 * day));
    const maxAge = Number(/Max-Age=(\d+)/.exec(cookies(second)[0]!)?.[1]);
    expect(maxAge).toBeGreaterThan(day / 1000 - 60);
    expect(maxAge).toBeLessThanOrEqual(day / 1000);
  });

  it('ends every session of the user when a used token comes back', async () => {
    const stolen = tokenOf(await signIn('reuse'));
    const elsewhere = tokenOf(await signIn('reuse'));
    const bystander = tokenOf(await signIn('bystander'));
    const current = await refresh(stolen).expect(200);
    const { id } = userOf(current);
    await age(stolen);

    const answer = await refresh(stolen).expect(401);

    expect(clears(answer)).toBe(true);
    expect(await sessionsOf(id)).toEqual([]);
    await refresh(tokenOf(current)).expect(401);
    await refresh(elsewhere).expect(401);
    await refresh(bystander).expect(200);
    expect(output).toContain(id);
    expect(output).toContain('used refresh token');
  });

  it('keeps a new session when a stale one of another device returns', async () => {
    const used = tokenOf(await signIn('stale'));
    const otherDevice = tokenOf(await signIn('stale'));
    await refresh(used).expect(200);
    await age(used);
    await refresh(used).expect(401);
    const again = tokenOf(await signIn('stale'));

    await refresh(otherDevice).expect(401);
    await refresh(used).expect(401);

    await refresh(again).expect(200);
  });

  it('leaves one session of concurrent refreshes with one token', async () => {
    const signedIn = await signIn('race');

    const answers = await Promise.all(
      Array.from({ length: 6 }, () => refresh(tokenOf(signedIn))),
    );

    expect(answers.map(({ status }) => status)).toEqual(Array(6).fill(200));
    const live = (await sessionsOf(userOf(signedIn).id)).filter(
      (session) => !session.revokedAt,
    );
    expect(live).toHaveLength(1);
    expect(answers.map((answer) => hashOf(tokenOf(answer)))).toContain(
      live[0]!.tokenHash,
    );
  });

  it('answers again when the answer to a refresh was lost', async () => {
    const signedIn = await signIn('lost');
    const sent = tokenOf(signedIn);
    await refresh(sent).expect(200);
    await age(sent, 30_000);
    const usedAt = async () =>
      (
        await prisma.session.findUniqueOrThrow({
          where: { tokenHash: hashOf(sent) },
        })
      ).revokedAt;
    const first = await usedAt();

    const retry = await refresh(sent).expect(200);
    await refresh(sent).expect(200);
    const last = tokenOf(await refresh(sent).expect(200));

    expect(userOf(retry).id).toBe(userOf(signedIn).id);
    // The window does not slide.
    expect(await usedAt()).toEqual(first);
    await refresh(last).expect(200);
  });

  it('keeps the sign-in time over an answer which was lost', async () => {
    const sent = tokenOf(await signIn('lost-capped'));
    const signedInAt = new Date(Date.now() - 29 * 24 * 60 * 60 * 1000);
    await change(sent, { createdAt: signedInAt });
    await refresh(sent).expect(200);

    const retry = tokenOf(await refresh(sent).expect(200));

    const stored = await prisma.session.findUniqueOrThrow({
      where: { tokenHash: hashOf(retry) },
    });
    expect(stored.createdAt).toEqual(signedInAt);
  });

  it('ends everything when the successor has been used', async () => {
    const sent = tokenOf(await signIn('moved-on'));
    const next = tokenOf(await refresh(sent).expect(200));
    const last = await refresh(next).expect(200);

    await refresh(sent).expect(401);

    expect(await sessionsOf(userOf(last).id)).toEqual([]);
  });

  it('ends everything when a replaced successor comes back', async () => {
    const sent = tokenOf(await signIn('replaced-successor'));
    const lost = tokenOf(await refresh(sent).expect(200));
    const retry = await refresh(sent).expect(200);

    await refresh(lost).expect(401);

    expect(await sessionsOf(userOf(retry).id)).toEqual([]);
  });

  it('ends only the chain at a logout within the window', async () => {
    const sent = tokenOf(await signIn('quitting'));
    const elsewhere = tokenOf(await signIn('quitting'));
    const lost = tokenOf(await refresh(sent).expect(200));

    await logout(sent).expect(204);

    await refresh(sent).expect(401);
    await refresh(lost).expect(401);
    await refresh(elsewhere).expect(200);
  });

  it('does not answer again for a session which has been ended', async () => {
    const sent = tokenOf(await signIn('closed'));
    const next = tokenOf(await refresh(sent).expect(200));
    await logout(next).expect(204);

    await refresh(sent).expect(401);
  });

  it('leaves nothing when reuse meets a refresh under way', async () => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const signedIn = await signIn('crossing');
      const used = tokenOf(signedIn);
      const current = tokenOf(await refresh(used).expect(200));

      await Promise.all([refresh(current), refresh(used)]);

      expect(await sessionsOf(userOf(signedIn).id)).toEqual([]);
    }
  });

  it('refuses an expired token without ending the other sessions', async () => {
    const old = tokenOf(await signIn('expired'));
    const other = tokenOf(await signIn('expired'));
    await change(old, { expiresAt: new Date(Date.now() - 1000) });

    const answer = await refresh(old).expect(401);

    expect(clears(answer)).toBe(true);
    await refresh(other).expect(200);
  });

  it('drops expired sessions at sign-in and at rotation only', async () => {
    const signedIn = await signIn('pruned');
    const { id } = userOf(signedIn);
    const used = tokenOf(signedIn);
    await refresh(used).expect(200);
    const expired = tokenOf(await signIn('pruned'));
    await change(expired, { expiresAt: new Date(Date.now() - 1000) });

    const fresh = tokenOf(await signIn('pruned'));

    const hashes = async () =>
      (await sessionsOf(id)).map((session) => session.tokenHash);
    expect(await hashes()).not.toContain(hashOf(expired));
    // Used but not expired: needed to notice that it comes back.
    expect(await hashes()).toContain(hashOf(used));

    await change(used, { expiresAt: new Date(Date.now() - 1000) });
    await refresh(fresh).expect(200);
    expect(await hashes()).not.toContain(hashOf(used));
  });

  it('refuses a disabled user and ends the sessions', async () => {
    const signedIn = await signIn('disabled');
    const { id } = userOf(signedIn);
    await signIn('disabled');
    await prisma.user.update({ where: { id }, data: { isActive: false } });

    const answer = await refresh(tokenOf(signedIn)).expect(403);

    expect(clears(answer)).toBe(true);
    expect(await sessionsOf(id)).toEqual([]);
  });

  it('refuses a missing, unknown or malformed token', async () => {
    await refresh().expect(401);
    await refresh('x'.repeat(43)).expect(401);
    await refresh('nonsense').expect(401);
  });

  it('logs out the presented session only, any number of times', async () => {
    const here = await signIn('leaving');
    const there = tokenOf(await signIn('leaving'));

    const answer = await logout(tokenOf(here)).expect(204);

    expect(clears(answer)).toBe(true);
    await logout(tokenOf(here)).expect(204);
    await logout().expect(204);
    await refresh(tokenOf(here)).expect(401);
    await refresh(there).expect(200);
  });

  it.each(['replaced', 'other'])(
    'ends the session of the cookie at a sign-in as %s',
    async (who) => {
      const before = tokenOf(await signIn('replaced'));
      const elsewhere = tokenOf(await signIn('replaced'));

      const after = tokenOf(await signIn(who, before));

      await refresh(before).expect(401);
      await refresh(elsewhere).expect(200);
      await refresh(after).expect(200);
    },
  );

  it('takes a used cookie at sign-in as reuse, and still signs in', async () => {
    const used = tokenOf(await signIn('returning'));
    const thief = tokenOf(await refresh(used).expect(200));
    await age(used);

    const fresh = tokenOf(await signIn('returning', used));

    await refresh(thief).expect(401);
    await refresh(fresh).expect(200);
    expect(output).toContain('used refresh token');
  });

  it('keeps the session of the cookie when the sign-in is refused', async () => {
    const token = tokenOf(await signIn('kept'));
    verify.mockResolvedValueOnce({
      ...person('kept'),
      hostedDomain: 'other.example',
    });

    await post('/auth/google', token)
      .send({ idToken: 'invented-id-token' })
      .expect(403);

    await refresh(token).expect(200);
  });

  it('takes a used token at logout as reuse', async () => {
    const stolen = tokenOf(await signIn('late'));
    const thief = tokenOf(await refresh(stolen).expect(200));
    await age(stolen);

    await logout(stolen).expect(204);

    await refresh(thief).expect(401);
  });

  it.each(['/auth/refresh', '/auth/logout', '/auth/google'])(
    'refuses %s without the header of the application',
    async (path) => {
      const token = tokenOf(await signIn('forged'));
      verify.mockResolvedValue(person('forged'));

      // As a form of a sibling subdomain would send it: no preflight.
      const answer = await request(app.getHttpServer())
        .post(path)
        .set('Cookie', `__Host-refresh=${token}`)
        .type('form')
        .send({ idToken: 'invented-id-token' })
        .expect(403);

      expect(cookies(answer)).toEqual([]);
      await refresh(token).expect(200);
    },
  );

  it('does not let another origin send the cookie', async () => {
    const preflight = await request(app.getHttpServer())
      .options('/auth/refresh')
      .set('Origin', ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'x-requested-with');

    expect(preflight.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(
      preflight.headers['access-control-allow-credentials'],
    ).toBeUndefined();
  });

  it('keeps refresh tokens and emails out of the log', async () => {
    const first = tokenOf(await signIn('silent'));
    const second = tokenOf(await refresh(first).expect(200));
    await age(first);
    await refresh(first).expect(401);
    await logout(second).expect(204);

    expect(output).toContain('/auth/refresh');
    for (const value of [first, second, hashOf(first), DOMAIN, 'Invented']) {
      expect(output).not.toContain(value);
    }
  });
});
