import { jest } from '@jest/globals';
import { BadGatewayException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request, { type Response } from 'supertest';
import { ServiceStart } from '../src/alerts/service-start.js';
import { AppModule } from '../src/app.module.js';
import {
  CompaniesService,
  type CompanyLookup,
  NoDataException,
} from '../src/companies/companies.service.js';
import { type Env, parseEnv } from '../src/config/env.js';
import { setUpApp } from '../src/http/set-up-app.js';
import { LOG_DESTINATION } from '../src/logging/logging.module.js';
import { MetricsService } from '../src/metrics/metrics.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { authorization, TEST_JWT_SECRET } from './auth.js';

interface Schema {
  $ref?: string;
  type?: string;
  nullable?: boolean;
  enum?: unknown[];
  allOf?: Schema[];
  items?: Schema;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: Schema | boolean;
}

interface Operation {
  responses: Record<
    string,
    { content?: Record<string, { schema?: Schema }> } | undefined
  >;
}

interface Document {
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, Schema> };
}

const FULL: CompanyLookup = {
  edrpou: '12345678',
  name: 'Invented LLC',
  supportPartner: 'Demo-support',
  vat: {
    isPayer: true,
    vatNumber: '000000000000',
    registrationDate: '2020-01-01',
  },
  licenses: [
    {
      externalId: 'L-1',
      type: 'LOCAL',
      dealerName: 'Invented dealer',
      issuedAt: '2020-01-01',
      modules: [{ name: 'base', expiresAt: '2030-01-01' }],
    },
  ],
  modules: [{ name: 'base', expiresAt: '2030-01-01', status: 'active' }],
  certificates: [
    {
      serial: 'S-1',
      name: 'Invented certificate',
      type: 'invented',
      storageType: 'file',
      crypt: 'SIGN',
      startDate: '2020-01-01',
      endDate: '2030-01-01',
      status: 'active',
      ipn: '0000000000',
      adminReg: 'invented',
      email: 'nobody@example.test',
      phone: '000',
      address: 'invented',
      city: 'invented',
    },
  ],
  sources: {
    one: {
      status: 'found',
      origin: 'stale',
      fetchedAt: '2026-01-01T00:00:00.000Z',
      errorClass: 'transient',
      error: 'timeout',
    },
    two: {
      status: 'found',
      origin: 'partial',
      fetchedAt: '2026-01-01T00:00:00.000Z',
      unavailable: ['vat'],
    },
  },
};

const BARE: CompanyLookup = {
  edrpou: '12345678',
  name: null,
  supportPartner: null,
  vat: null,
  licenses: [],
  modules: [],
  certificates: [
    {
      serial: 'S-2',
      name: 'Invented certificate',
      type: 'invented',
      crypt: 'UNKNOWN',
      endDate: null,
      status: 'unknown',
    },
  ],
  sources: { one: { status: 'unknown' } },
};

describe('API contract (e2e)', () => {
  let app: NestExpressApplication | undefined;
  let output = '';
  const lookup = jest.fn<CompaniesService['lookup']>();

  async function start(changes: Partial<Env> = {}) {
    output = '';
    const env: Env = {
      ...parseEnv(process.env),
      NODE_ENV: 'test',
      AUTH_DISABLED: false,
      JWT_SECRET: TEST_JWT_SECRET,
      METRICS_TOKEN: undefined,
      RATE_LIMIT: 100,
      TRUST_PROXY: undefined,
      CORS_ORIGINS: [],
      ...changes,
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
  }

  const http = () => request(app!.getHttpServer());
  const lookUp = (code = '12345678') =>
    http().get(`/companies/${code}`).set('Authorization', authorization());
  const signIn = (body: string) =>
    http()
      .post('/auth/google')
      .set('X-Requested-With', 'test')
      .set('Content-Type', 'application/json')
      .send(body);
  const document = async () =>
    (await http().get('/docs-json').expect(200)).body as Document;

  beforeEach(() => lookup.mockReset());

  afterEach(async () => {
    jest.restoreAllMocks();
    await app?.close();
    app = undefined;
  });

  describe('/docs-json', () => {
    /** What is wrong with a schema which should tell a client what it gets. */
    function holes(
      doc: Document,
      schema: Schema | undefined,
      at: string,
      seen = new Set<string>(),
    ): string[] {
      if (!schema) return [`${at}: no schema`];
      if (schema.$ref) {
        if (seen.has(schema.$ref)) return [];
        seen.add(schema.$ref);
        const name = schema.$ref.split('/').at(-1)!;
        return holes(doc, doc.components.schemas[name], name, seen);
      }
      if (schema.allOf) {
        return schema.allOf.flatMap((part) => holes(doc, part, at, seen));
      }
      if (schema.type === 'array') {
        return holes(doc, schema.items, `${at}[]`, seen);
      }
      const properties = Object.entries(schema.properties ?? {});
      const extra = schema.additionalProperties;
      // `true` alone says nothing about what comes.
      const open = extra === true || extra === undefined;
      if (schema.type === 'object' && !properties.length && open) {
        return [`${at}: an object of nothing`];
      }
      if (!schema.type && !properties.length && !schema.enum) {
        return [`${at}: no type`];
      }
      return [
        ...properties.flatMap(([key, value]) =>
          holes(doc, value, `${at}.${key}`, seen),
        ),
        ...(typeof extra === 'object'
          ? holes(doc, extra, `${at}.*`, seen)
          : []),
      ];
    }

    it('has a schema for every response code of every route', async () => {
      await start();
      const doc = await document();

      const problems = Object.entries(doc.paths).flatMap(([path, item]) =>
        Object.entries(item).flatMap(([method, { responses }]) =>
          Object.entries(responses).flatMap(([status, response]) => {
            const at = `${method} ${path} ${status}`;
            const content = Object.values(response?.content ?? {});
            if (status === '204') return [];
            if (!content.length) return [`${at}: no content`];
            return content.flatMap(({ schema }) => holes(doc, schema, at));
          }),
        ),
      );

      expect(problems).toEqual([]);
    });

    it('lists for a bulk problem the same values as for a source', async () => {
      await start();
      const { schemas } = (await document()).components;

      for (const field of ['errorClass', 'error', 'unavailable']) {
        const of = (name: string) => schemas[name].properties![field];
        expect(of('BulkProblemDto')).toMatchObject(
          field === 'unavailable'
            ? { items: of('SourceStateDto').items }
            : { enum: of('SourceStateDto').enum },
        );
      }
    });

    it('lists the codes each route answers with', async () => {
      await start();
      const doc = await document();

      const codes = Object.fromEntries(
        Object.entries(doc.paths).flatMap(([path, item]) =>
          Object.entries(item).map(([method, { responses }]) => [
            `${method.toUpperCase()} ${path}`,
            Object.keys(responses).join(' '),
          ]),
        ),
      );

      expect(codes).toEqual({
        'GET /companies/{edrpou}': '200 400 401 404 429 500 502',
        'POST /bulk': '202 400 401 409 413 415 429 500 503',
        'GET /bulk': '200 401 429 500',
        'GET /bulk/{id}': '200 401 404 429 500',
        'DELETE /bulk/{id}': '204 401 404 429 500',
        'POST /auth/google': '200 400 401 403 413 415 429 500 503',
        'POST /auth/refresh': '200 400 401 403 413 415 429 500 503',
        'POST /auth/logout': '204 400 403 413 415 429 500 503',
        'GET /auth/me': '200 401 403 429 500 503',
        'POST /auth/demo': '200 400 403 404 413 415 429 500 503',
        'GET /auth/methods': '200 429 500',
        'GET /health': '200 503',
        'GET /health/live': '200 503',
        'GET /health/ready': '200 503',
        'GET /metrics': '200 401 429 500',
      });
    });

    /** Where a body differs from what the document says about it. */
    function differences(
      doc: Document,
      schema: Schema,
      value: unknown,
      at = 'body',
    ): string[] {
      if (value === null) {
        return schema.nullable ? [] : [`${at}: null`];
      }
      if (schema.$ref) {
        const name = schema.$ref.split('/').at(-1)!;
        return differences(doc, doc.components.schemas[name], value, at);
      }
      if (schema.allOf) {
        return schema.allOf.flatMap((part) =>
          differences(doc, part, value, at),
        );
      }
      if (schema.enum && !schema.enum.includes(value)) {
        return [`${at}: ${JSON.stringify(value)} is not listed`];
      }
      if (Array.isArray(value)) {
        return value.flatMap((item, i) =>
          differences(doc, schema.items ?? {}, item, `${at}[${i}]`),
        );
      }
      const expected = schema.type === 'integer' ? 'number' : schema.type;
      if (typeof value !== expected) return [`${at}: not ${schema.type}`];
      if (typeof value !== 'object') return [];

      const given = value as Record<string, unknown>;
      const extra = schema.additionalProperties;
      return [
        ...(schema.required ?? [])
          .filter((key) => !(key in given))
          .map((key) => `${at}.${key}: absent`),
        ...Object.entries(given).flatMap(([key, item]) => {
          const found =
            schema.properties?.[key] ??
            (typeof extra === 'object' ? extra : undefined);
          if (!found && extra === true) return [];
          return found
            ? differences(doc, found, item, `${at}.${key}`)
            : [`${at}.${key}: not documented`];
        }),
      ];
    }

    it.each([
      ['every field', FULL],
      ['no optional field', BARE],
    ])('describes a company with %s', async (_, company) => {
      await start();
      const doc = await document();
      lookup.mockResolvedValue(company);

      const { body } = await lookUp().expect(200);

      const { responses } = doc.paths['/companies/{edrpou}'].get;
      const { schema } = responses['200']!.content!['application/json'];
      expect(differences(doc, schema!, body)).toEqual([]);
    });

    it.each([
      ['a company', () => Promise.resolve(FULL)],
      ['a company with no optional field', () => Promise.resolve(BARE)],
      [
        'a failure',
        () =>
          Promise.reject(new NoDataException({ one: { status: 'unknown' } })),
      ],
    ])('describes a bulk search which found %s', async (_, answer) => {
      await start();
      const doc = await document();
      lookup.mockImplementation(answer);
      const differ = (path: string, status: number, body: unknown) => {
        const method = status === 202 ? 'post' : 'get';
        const { content } = doc.paths[path][method].responses[status]!;
        return differences(doc, content!['application/json'].schema!, body);
      };

      const taken = await http()
        .post('/bulk')
        .set('Authorization', authorization())
        .send({ codes: ['12345678'] })
        .expect(202);
      const { body } = await http()
        .get(`/bulk/${(taken.body as { id: string }).id}`)
        .set('Authorization', authorization())
        .expect(200);

      expect(body).toMatchObject({ done: 1 });
      expect(differ('/bulk', 202, taken.body)).toEqual([]);
      expect(differ('/bulk/{id}', 200, body)).toEqual([]);

      const listed = await http()
        .get('/bulk')
        .set('Authorization', authorization())
        .expect(200);
      expect(listed.body).toHaveLength(1);
      expect(differ('/bulk', 200, listed.body)).toEqual([]);
    });

    it.each([
      ['passed', 200],
      ['failed', 503],
    ])('describes a health check which %s', async (_, status) => {
      await start();
      const doc = await document();
      if (status === 503) {
        jest
          .spyOn(app!.get(PrismaService), '$queryRaw')
          .mockRejectedValue(new Error('connect ECONNREFUSED'));
      }

      const { body } = await http().get('/health/ready').expect(status);

      const { responses } = doc.paths['/health/ready'].get;
      const { schema } = responses[status]!.content!['application/json'];
      expect(differences(doc, schema!, body)).toEqual([]);
    });
  });

  describe('errors', () => {
    function expectError(
      response: Response,
      statusCode: number,
      error: string,
      message: string,
    ) {
      expect(response.status).toBe(statusCode);
      expect(response.body).toEqual({
        statusCode,
        error,
        message,
        requestId: response.headers['x-request-id'],
      });
    }

    it('gives a refusal of a guard', async () => {
      await start();

      expectError(
        await http().get('/companies/12345678'),
        401,
        'Unauthorized',
        'Unauthorized',
      );
      expectError(
        await http().post('/auth/logout'),
        403,
        'Forbidden',
        'The X-Requested-With header is required',
      );
    });

    it('gives a refusal of a pipe', async () => {
      await start();

      expectError(
        await lookUp('abc'),
        400,
        'Bad Request',
        'Invalid EDRPOU code "abc", must be 8 or 10 digits',
      );
    });

    it.each([
      [new NotFoundException('Company not found'), 404, 'Not Found'],
      [new BadGatewayException('No answer'), 502, 'Bad Gateway'],
    ])('gives what a service throws: %s', async (thrown, status, error) => {
      await start();
      lookup.mockRejectedValue(thrown);

      expectError(await lookUp(), status, error, thrown.message);
    });

    it('gives an unknown route', async () => {
      await start();

      expectError(
        await http().get('/nowhere'),
        404,
        'Not Found',
        'Cannot GET /nowhere',
      );
    });

    it('gives a body which is not JSON, or too large a one', async () => {
      await start();

      const broken = await signIn('{"idToken":');
      // The text is that of the JSON parser of Node, which its versions change.
      const { message } = broken.body as { message: unknown };
      expect(message).toEqual(expect.stringMatching(/.+/));
      expectError(broken, 400, 'Bad Request', message as string);
      expectError(
        await signIn(JSON.stringify({ idToken: 'a'.repeat(200_000) })),
        413,
        'Payload Too Large',
        'request entity too large',
      );
    });

    it('keeps Retry-After of a refused request', async () => {
      await start({ RATE_LIMIT: 1, RATE_LIMIT_WINDOW_SEC: 60 });
      await lookUp('abc').expect(400);

      const refused = await lookUp('abc');

      expectError(refused, 429, 'Too Many Requests', 'Too Many Requests');
      expect(refused.headers['retry-after']).toBe('60');
    });

    it('tells nothing of an unexpected exception, but logs it masked', async () => {
      await start();
      lookup.mockRejectedValue(new Error('broke at 1234567890'));

      expectError(
        await lookUp(),
        500,
        'Internal Server Error',
        'Internal server error',
      );
      expect(output).toContain('broke at ***');
      expect(output).not.toContain('1234567890');
    });

    it('is JSON also where the route answers with another type', async () => {
      await start({ AUTH_DISABLED: true });
      jest
        .spyOn(app!.get(MetricsService).registry, 'metrics')
        .mockRejectedValue(new Error('no metrics'));

      const response = await http().get('/metrics');

      expect(response.headers['content-type']).toContain('application/json');
      expectError(
        response,
        500,
        'Internal Server Error',
        'Internal server error',
      );
    });

    it('takes the id of a client only if it is a UUID', async () => {
      await start();
      const id = '3f2c1b9a-8d7e-4f60-9a1b-2c3d4e5f6071';

      const own = await http().get('/nowhere').set('X-Request-Id', id);
      const unsafe = await http()
        .get('/nowhere')
        .set('X-Request-Id', '<script>');

      expect(own.body).toMatchObject({ requestId: id });
      expect(unsafe.body.requestId).not.toBe('<script>');
      expect(output).not.toContain('<script>');
    });

    it('leaves the report of a failed health check as it is', async () => {
      await start();
      jest
        .spyOn(app!.get(PrismaService), '$queryRaw')
        .mockRejectedValue(new Error('connect ECONNREFUSED'));

      const { body } = await http().get('/health/ready').expect(503);

      expect(body).toEqual({
        status: 'error',
        info: {},
        error: { database: expect.objectContaining({ status: 'down' }) },
        details: { database: expect.objectContaining({ status: 'down' }) },
      });
    });
  });
});
