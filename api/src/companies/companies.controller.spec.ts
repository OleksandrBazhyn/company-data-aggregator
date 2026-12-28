import { jest } from '@jest/globals';
import {
  BadGatewayException,
  type INestApplication,
  NotFoundException,
} from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { parseEnv } from '../config/env.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { MockProvider } from '../providers/mock.provider.js';
import { CompaniesController } from './companies.controller.js';
import { CompaniesModule } from './companies.module.js';
import { CompanyRecorder } from './company-recorder.js';
import { type CompanyLookup, CompaniesService } from './companies.service.js';

// Goes through HTTP: a direct method call would skip the route and the pipe.
describe('CompaniesController', () => {
  let app: INestApplication<App>;
  const lookup = jest.fn<CompaniesService['lookup']>();

  const company: CompanyLookup = {
    edrpou: '12345678',
    name: 'Демо-компанія',
    supportPartner: null,
    vat: null,
    licenses: [],
    modules: [],
    certificates: [],
    sources: {
      mock: {
        status: 'found',
        origin: 'live',
        fetchedAt: '2026-01-01T00:00:00.000Z',
      },
    },
  };

  const get = (code: string) =>
    request(app.getHttpServer()).get(`/companies/${code}`);

  beforeEach(async () => {
    lookup.mockReset();
    lookup.mockResolvedValue(company);

    const moduleRef = await Test.createTestingModule({
      controllers: [CompaniesController],
      providers: [{ provide: CompaniesService, useValue: { lookup } }],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('returns what the service found', async () => {
    await get('12345678').expect(200, company);
  });

  it.each(['12345678', '1234567890', '00000001'])(
    'passes %s to the service unchanged',
    async (code) => {
      await get(code).expect(200);

      expect(lookup).toHaveBeenCalledTimes(1);
      expect(lookup).toHaveBeenCalledWith(code, { refresh: undefined });
    },
  );

  it.each(['abc', '1234567', '123456789'])(
    'answers 400 for %s and does not call the service',
    async (code) => {
      await get(code).expect(400);

      expect(lookup).not.toHaveBeenCalled();
    },
  );

  describe.each(['refresh', 'stale'])('the %s parameter', (name) => {
    it.each([true, false])('passes %s to the service', async (value) => {
      await get(`12345678?${name}=${value}`).expect(200);

      expect(lookup).toHaveBeenCalledWith('12345678', { [name]: value });
    });

    it.each(['1', 'yes', 'TRUE', '', `true&${name}=false`])(
      'answers 400 for "%s" and does not call the service',
      async (value) => {
        await get(`12345678?${name}=${value}`).expect(400);

        expect(lookup).not.toHaveBeenCalled();
      },
    );

    it('is documented as an optional boolean', () => {
      const document = SwaggerModule.createDocument(
        app,
        new DocumentBuilder().build(),
      );

      expect(
        document.paths['/companies/{edrpou}']?.get?.parameters,
      ).toContainEqual(
        expect.objectContaining({
          name,
          in: 'query',
          required: false,
          schema: { type: 'boolean' },
        }),
      );
    });
  });

  it.each([
    [404, new NotFoundException()],
    [502, new BadGatewayException()],
  ])('answers %i if the service throws it', async (status, error) => {
    lookup.mockRejectedValue(error);

    await get('12345678').expect(status);
  });
});

describe('GET /companies/:edrpou with the cache', () => {
  let app: INestApplication<App>;
  let source: jest.Spied<MockProvider['fetch']>;

  beforeEach(async () => {
    source = jest.spyOn(MockProvider.prototype, 'fetch').mockResolvedValue({
      status: 'found',
      fetchedAt: '2026-01-01T00:00:00.000Z',
      data: { name: 'Демо-компанія' },
    });
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          ignoreEnvVars: true,
          validate: () =>
            parseEnv({
              DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
              PROVIDERS: 'mock',
            }),
        }),
        PrismaModule,
        CompaniesModule,
      ],
    })
      .overrideProvider(CompanyRecorder)
      .useValue({ record: () => undefined })
      .overrideProvider(PrismaService)
      // No database in unit tests: saving a snapshot does nothing.
      .useValue({
        providerSnapshot: { upsert: () => Promise.resolve() },
        sourceStatus: {
          findMany: () => Promise.resolve([]),
          upsert: () => Promise.resolve(),
        },
        outboxEvent: { create: () => Promise.resolve() },
      })
      .compile();

    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    source.mockRestore();
    await app.close();
  });

  it('asks the source again only for refresh=true', async () => {
    const get = (query = '') =>
      request(app.getHttpServer()).get(`/companies/12345678${query}`);

    await get().expect(200);
    await get().expect(200);
    await get('?refresh=false').expect(200);
    expect(source).toHaveBeenCalledTimes(1);

    await get('?refresh=true').expect(200);
    expect(source).toHaveBeenCalledTimes(2);
  });
});
