import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { setTimeout as pause } from 'node:timers/promises';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { authorization, TEST_JWT_SECRET } from './auth.js';
import { startReceiver } from './receiver.js';
import { createTemporaryDatabase } from './temporary-database.js';

// What only the whole application shows: that a change of state of a source
// reaches the receiver which the environment names.
describe('Alerts of the application (e2e)', () => {
  const before = { ...process.env };
  let database: Awaited<ReturnType<typeof createTemporaryDatabase>>;
  let receiver: Awaited<ReturnType<typeof startReceiver>>;
  let app: INestApplication<App> | undefined;

  beforeAll(async () => {
    database = await createTemporaryDatabase();
    receiver = await startReceiver();
    Object.assign(process.env, {
      DATABASE_URL: database.url,
      ALERT_WEBHOOK_URL: receiver.url,
      ALERT_WEBHOOK_SECRET: 'not-a-real-secret-of-the-test',
      PROVIDERS: 'mock',
      MOCK_FAULT: 'server_error',
      BREAKER_FAILURES: '5',
      JWT_SECRET: TEST_JWT_SECRET,
    });
    // The environment is read when the module is loaded.
    const { AppModule } = await import('../src/app.module.js');
    const { LOG_DESTINATION } =
      await import('../src/logging/logging.module.js');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(LOG_DESTINATION)
      .useValue({ write: () => undefined })
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
  }, 30_000);

  afterAll(async () => {
    await app?.close();
    await receiver?.close();
    await database?.drop();
    process.env = before;
  });

  const types = () =>
    receiver.deliveries.map(
      ({ body }) => (JSON.parse(body) as { type: string }).type,
    );

  it('posts source.down once the breaker of a broken source opens', async () => {
    for (const code of ['12345671', '12345672', '12345673']) {
      await request(app!.getHttpServer())
        .get(`/companies/${code}`)
        .set('Authorization', authorization())
        .expect(502);
    }

    for (let i = 0; i < 250 && !types().includes('source.down'); i += 1) {
      await pause(20);
    }

    expect(types()).toEqual(['service.started', 'source.down']);
  }, 30_000);
});
