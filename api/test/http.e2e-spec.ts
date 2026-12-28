import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ServiceStart } from '../src/alerts/service-start.js';
import { AppModule } from '../src/app.module.js';
import { type Env, parseEnv } from '../src/config/env.js';
import { setUpApp } from '../src/http/set-up-app.js';
import { LOG_DESTINATION } from '../src/logging/logging.module.js';
import { authorization, TEST_JWT_SECRET } from './auth.js';

const ORIGIN = 'https://web.example.test';

// What stands between the network and the controllers: limits and headers.
describe('HTTP protection (e2e)', () => {
  let app: NestExpressApplication | undefined;
  let output = '';

  async function start(changes: Partial<Env> = {}) {
    output = '';
    const env: Env = {
      ...parseEnv(process.env),
      NODE_ENV: 'test',
      AUTH_DISABLED: false,
      JWT_SECRET: TEST_JWT_SECRET,
      RATE_LIMIT: 2,
      RATE_LIMIT_WINDOW_SEC: 60,
      TRUST_PROXY: undefined,
      CORS_ORIGINS: [],
      ...changes,
    };
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ConfigService)
      .useValue({ get: (key: keyof Env) => env[key] })
      .overrideProvider(ServiceStart)
      .useValue({})
      .overrideProvider(LOG_DESTINATION)
      .useValue({ write: (line: string) => (output += line) })
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setUpApp(app);
    await app.init();
  }

  const http = () => request(app!.getHttpServer());
  /** Answered by the validation, so that no source and no table is touched. */
  const lookUp = (forwardedFor?: string) => {
    const pending = http()
      .get('/companies/abc')
      .set('Authorization', authorization());
    return forwardedFor
      ? pending.set('X-Forwarded-For', forwardedFor)
      : pending;
  };

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('limits a client but not the health checks', async () => {
    await start();
    await lookUp().expect(400);
    await lookUp().expect(400);

    const refused = await lookUp().expect(429);

    expect(refused.headers['retry-after']).toBe('60');
    for (const path of ['/health', '/health/live', '/health/ready']) {
      for (let i = 0; i < 3; i += 1) await http().get(path).expect(200);
    }
  });

  it('leaves one record for a refused request, and no warning', async () => {
    await start({ RATE_LIMIT: 1 });
    await lookUp().expect(400);
    output = '';

    await lookUp().expect(429);

    const records = output.split('\n').filter(Boolean);
    expect(records).toHaveLength(1);
    expect(JSON.parse(records[0])).toMatchObject({ level: 30 });
  });

  it('ignores X-Forwarded-For unless a proxy is trusted', async () => {
    await start();
    await lookUp('203.0.113.1').expect(400);
    await lookUp('203.0.113.2').expect(400);

    await lookUp('203.0.113.3').expect(429);
  });

  it.each<[string, Env['TRUST_PROXY']]>([
    ['a number of hops', 1],
    ['the addresses of the proxy', ['loopback']],
  ])('counts each client behind a proxy named by %s', async (_, trust) => {
    await start({ TRUST_PROXY: trust, RATE_LIMIT: 1 });
    await lookUp('203.0.113.1').expect(400);
    await lookUp('203.0.113.2').expect(400);

    // What the client itself wrote stands before what the proxy added.
    await lookUp('198.51.100.7, 203.0.113.1').expect(429);
  });

  it.each([
    ['a port', '203.0.113.1:50123', '203.0.113.1:50124'],
    ['an IPv6 port', '[2001:db8::1]:443', '2001:db8::2'],
    ['no address at all', 'unknown', 'something-else'],
  ])('keeps one count for a forwarded value with %s', async (_, a, b) => {
    await start({ TRUST_PROXY: 1, RATE_LIMIT: 1 });
    await lookUp(a).expect(400);

    await lookUp(b).expect(429);
  });

  it('adds the security headers', async () => {
    await start();

    const { headers } = await http().get('/health/live').expect(200);

    expect(headers['content-security-policy']).toContain("default-src 'self'");
    expect(headers['strict-transport-security']).toBeDefined();
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers).not.toHaveProperty('x-powered-by');
  });

  it('serves the docs outside production, also over plain HTTP', async () => {
    await start();

    const page = await http().get('/docs').expect(200);

    expect(page.headers['content-security-policy']).not.toContain(
      'upgrade-insecure-requests',
    );
    // Inline scripts would be blocked by the policy.
    expect(page.text).not.toMatch(/<script>(?!\s*<\/script>)/);
    await http().get('/docs/swagger-ui-init.js').expect(200);
  });

  it('serves no docs in production', async () => {
    await start({ NODE_ENV: 'production' });

    const response = await http().get('/docs').expect(404);

    expect(response.headers['content-security-policy']).toContain(
      'upgrade-insecure-requests',
    );
  });

  it('serves the docs of a demo also in production', async () => {
    await start({
      NODE_ENV: 'production',
      AUTH_DEMO_LOGIN: true,
      RATE_LIMIT: 100,
    });

    const page = await http().get('/docs').expect(200);
    expect(page.text).not.toMatch(/<script>(?!\s*<\/script>)/);
    await http().get('/docs-json').expect(200);
    const direct = await http().get('/docs/swagger-ui-init.js').expect(200);
    expect(direct.text).not.toMatch(/"url": "\/api"/);
  });

  it('sends "Try it out" of the docs behind the web proxy through it', async () => {
    await start({ NODE_ENV: 'production', AUTH_DEMO_LOGIN: true });
    const init = (prefix: string) =>
      http()
        .get('/docs/swagger-ui-init.js')
        .set('X-Forwarded-Prefix', prefix)
        .expect(200);

    expect((await init('/api')).text).toMatch(/"url": "\/api"/);
    for (const other of ['//evil.example', 'https://evil.example', '']) {
      expect((await init(other)).text).not.toContain('evil.example');
    }
    // One request must not change what the next one gets.
    const later = await http().get('/docs/swagger-ui-init.js').expect(200);
    expect(later.text).not.toMatch(/"url": "\/api"/);
  });

  const preflight = (origin: string) =>
    http()
      .options('/companies/12345678')
      .set('Origin', origin)
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', 'authorization');

  it('lets no other origin in without a list', async () => {
    await start();

    const response = await preflight(ORIGIN);
    const simple = await http().get('/health/live').set('Origin', ORIGIN);

    for (const { headers } of [response, simple]) {
      expect(headers).not.toHaveProperty('access-control-allow-origin');
    }
  });

  it('answers the preflight of a listed origin without a token or a count', async () => {
    await start({ CORS_ORIGINS: [ORIGIN], RATE_LIMIT: 1 });

    for (let i = 0; i < 3; i += 1) {
      const response = await preflight(ORIGIN).expect(204);
      expect(response.headers).toMatchObject({
        'access-control-allow-origin': ORIGIN,
        'access-control-allow-headers': 'authorization',
      });
    }
    await lookUp().set('Origin', ORIGIN).expect(400);
    // The web app has to be able to read why, and for how long.
    const refused = await lookUp().set('Origin', ORIGIN).expect(429);
    expect(refused.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(refused.headers['access-control-expose-headers']).toBe(
      'Retry-After,X-Request-Id',
    );
  });

  it('gives an origin which is not listed nothing', async () => {
    await start({ CORS_ORIGINS: [ORIGIN] });

    const response = await preflight('https://other.example.test');

    expect(response.headers).not.toHaveProperty('access-control-allow-origin');
  });
});
