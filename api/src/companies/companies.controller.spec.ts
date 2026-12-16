import { jest } from '@jest/globals';
import {
  BadGatewayException,
  type INestApplication,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { CompaniesController } from './companies.controller.js';
import { type CompanyLookup, CompaniesService } from './companies.service.js';

// Goes through HTTP: a direct method call would skip the route and the pipe.
describe('CompaniesController', () => {
  let app: INestApplication<App>;
  const lookup = jest.fn<CompaniesService['lookup']>();

  const company: CompanyLookup = {
    edrpou: '12345678',
    name: 'Демо-компанія',
    vat: null,
    licenses: [],
    modules: [],
    certificates: [],
    sources: { mock: { status: 'found' } },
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
      expect(lookup).toHaveBeenCalledWith(code);
    },
  );

  it.each(['abc', '1234567', '123456789'])(
    'answers 400 for %s and does not call the service',
    async (code) => {
      await get(code).expect(400);

      expect(lookup).not.toHaveBeenCalled();
    },
  );

  it.each([
    [404, new NotFoundException()],
    [502, new BadGatewayException()],
  ])('answers %i if the service throws it', async (status, error) => {
    lookup.mockRejectedValue(error);

    await get('12345678').expect(status);
  });
});
