import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ServiceStart } from '../src/alerts/service-start.js';
import { AppModule } from '../src/app.module.js';
import { signAccessToken } from '../src/auth/access-token.js';
import { MAX_BULK_CODES } from '../src/bulk/bulk-codes.pipe.js';
import {
  CompaniesService,
  type CompanyLookup,
} from '../src/companies/companies.service.js';
import { type Env, parseEnv } from '../src/config/env.js';
import { setUpApp } from '../src/http/set-up-app.js';
import { LOG_DESTINATION } from '../src/logging/logging.module.js';
import { TEST_JWT_SECRET } from './auth.js';

const TAX_NUMBER = '1234567890';

describe('Bulk search (e2e)', () => {
  let app: NestExpressApplication;
  let output: string;
  const lookup = jest.fn<CompaniesService['lookup']>();

  const company = (code: string): CompanyLookup => ({
    edrpou: code,
    name: null,
    supportPartner: null,
    vat: null,
    licenses: [],
    modules: [],
    certificates: [],
    sources: {},
  });

  beforeEach(async () => {
    output = '';
    lookup.mockReset();
    lookup.mockImplementation((code) => Promise.resolve(company(code)));
    const env: Env = {
      ...parseEnv(process.env),
      NODE_ENV: 'test',
      AUTH_DISABLED: false,
      JWT_SECRET: TEST_JWT_SECRET,
      RATE_LIMIT: 100,
    };
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ConfigService)
      .useValue({ get: (key: keyof Env) => env[key] })
      .overrideProvider(ServiceStart)
      .useValue({})
      .overrideProvider(CompaniesService)
      .useValue({ lookup })
      .overrideProvider(LOG_DESTINATION)
      .useValue({ write: (line: string) => (output += line) })
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setUpApp(app);
    await app.init();
  });

  afterEach(() => app.close());

  const as = (id: string) =>
    `Bearer ${signAccessToken(TEST_JWT_SECRET, { id, role: 'USER' })}`;
  const post = (body: object, user = 'anna') =>
    request(app.getHttpServer())
      .post('/bulk')
      .set('Authorization', as(user))
      .send(body);
  const get = (id: string, user = 'anna') =>
    request(app.getHttpServer())
      .get(`/bulk/${id}`)
      .set('Authorization', as(user));
  const remove = (id: string, user = 'anna') =>
    request(app.getHttpServer())
      .delete(`/bulk/${id}`)
      .set('Authorization', as(user));

  it('takes a list, trimmed and without duplicates, and shows it to its owner', async () => {
    const { body } = await post({
      codes: [' 12345678 ', TAX_NUMBER, '12345678'],
    }).expect(202);
    expect(body).toEqual({ id: expect.any(String), total: 2 });
    const { id } = body as { id: string };

    const job = await get(id).expect(200);
    expect(job.body).toMatchObject({ id, total: 2, done: 2 });
    expect(
      (job.body as { results: { code: string }[] }).results.map((r) => r.code),
    ).toEqual(['12345678', TAX_NUMBER]);

    await get(id, 'borys').expect(404);
    await remove(id, 'borys').expect(404);
    await remove(id).expect(204);
    await get(id).expect(404);
  });

  it('lets a reloaded page find the job of its user', async () => {
    const { body } = await post({ codes: ['12345678'] }).expect(202);
    const { id } = body as { id: string };
    const list = (user: string) =>
      request(app.getHttpServer())
        .get('/bulk')
        .set('Authorization', as(user))
        .expect(200);

    expect((await list('anna')).body).toEqual([
      { id, state: 'finished', total: 1, done: 1 },
    ]);
    expect((await list('borys')).body).toEqual([]);
  });

  it('keeps the codes out of the log', async () => {
    lookup.mockRejectedValue(new Error(`broke at ${TAX_NUMBER}`));

    const { body } = await post({ codes: [TAX_NUMBER] }).expect(202);
    await get((body as { id: string }).id).expect(200);
    await post({ codes: [TAX_NUMBER, `${TAX_NUMBER}1`] }).expect(400);

    expect(output).toContain('/bulk');
    expect(output).not.toContain(TAX_NUMBER);
  });

  it('rejects the whole list, naming the invalid positions only', async () => {
    const { body } = await post({
      codes: ['12345678', '123', 12345678, '1234567890a'],
    }).expect(400);

    expect(body).toMatchObject({
      message: 'Codes must be 8 or 10 digits; invalid at positions 2, 3, 4',
    });
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each([
    {},
    { codes: [] },
    { codes: '12345678' },
    { codes: Array<string>(MAX_BULK_CODES + 1).fill('12345678') },
  ])('rejects a body without a list of a fitting size (%#)', async (body) => {
    await post(body).expect(400);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('takes the largest list allowed', async () => {
    const codes = Array.from({ length: MAX_BULK_CODES }, (_, i) =>
      String(1_000_000_000 + i),
    );

    const { body } = await post({ codes }).expect(202);

    expect(body).toMatchObject({ total: MAX_BULK_CODES });
  });

  it('answers 409 while the job of the user runs, and closes during it', async () => {
    lookup.mockImplementation(() => new Promise(() => undefined));
    await post({ codes: ['12345678'] }).expect(202);

    await post({ codes: ['12345678'] }).expect(409);
    await post({ codes: ['12345678'] }, 'borys').expect(202);
    // `afterEach` closes the application while the lookups hang.
  });

  it('needs a token', async () => {
    await request(app.getHttpServer())
      .post('/bulk')
      .send({ codes: ['12345678'] })
      .expect(401);
  });
});
