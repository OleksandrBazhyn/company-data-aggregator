import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { parseEnv } from '../config/env.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { DEFAULT_PROVIDER_CONCURRENCY } from '../resilience/limit-provider.js';
import { RETRY_BASE_DELAY_MS } from '../resilience/retry-provider.js';
import { httpFailure } from './http-failure.js';
import { MockProvider } from './mock.provider.js';
import {
  COMPANY_PROVIDERS,
  type CompanyDataProvider,
  DEFAULT_PROVIDER_TIMEOUT_MS,
  type ProviderResponse,
} from './provider.interface.js';
import { ProvidersModule } from './providers.module.js';

// No database in unit tests: an empty table.
const providerSnapshot = {
  findUnique: () => Promise.resolve(null),
  upsert: () => Promise.resolve(),
  deleteMany: () => Promise.resolve(),
};
const sourceStatus = {
  findMany: () => Promise.resolve([]),
  upsert: jest.fn(() => Promise.resolve()),
};
const sourceTransition = {
  create: jest.fn((_args: { data: object }) => Promise.resolve()),
};
const outboxEvent = { create: () => Promise.resolve() };
const $transaction = (queries: Promise<unknown>[]) => Promise.all(queries);

// Goes through the real ConfigModule, so the parsed array is what gets injected.
async function load(
  providers: string,
  fault?: string,
  breaker: { BREAKER_FAILURES?: string; BREAKER_PAUSE_SEC?: string } = {},
): Promise<CompanyDataProvider[]> {
  process.env['PROVIDERS'] = providers;
  if (fault === undefined) delete process.env['MOCK_FAULT'];
  else process.env['MOCK_FAULT'] = fault;
  delete process.env['BREAKER_FAILURES'];
  delete process.env['BREAKER_PAUSE_SEC'];
  Object.assign(process.env, breaker);
  process.env['DATABASE_URL'] = 'postgresql://u:p@localhost:5432/db';

  const moduleRef = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({
        isGlobal: true,
        ignoreEnvFile: true,
        validate: (raw) => parseEnv(raw as Record<string, string | undefined>),
      }),
      PrismaModule,
      ProvidersModule,
    ],
  })
    .overrideProvider(PrismaService)
    .useValue({
      providerSnapshot,
      sourceStatus,
      sourceTransition,
      outboxEvent,
      $transaction,
    })
    .compile();

  return moduleRef.get(COMPANY_PROVIDERS);
}

describe('ProvidersModule', () => {
  const original = {
    PROVIDERS: process.env['PROVIDERS'],
    DATABASE_URL: process.env['DATABASE_URL'],
    MOCK_FAULT: process.env['MOCK_FAULT'],
    MOCK_REQUESTS_FAULT: process.env['MOCK_REQUESTS_FAULT'],
    BREAKER_FAILURES: process.env['BREAKER_FAILURES'],
    BREAKER_PAUSE_SEC: process.env['BREAKER_PAUSE_SEC'],
    REQUEST_DEADLINE_MS: process.env['REQUEST_DEADLINE_MS'],
  };
  // Assigning `undefined` to process.env stores the string "undefined".
  afterEach(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('builds the providers listed in PROVIDERS, each once', async () => {
    const providers = await load(' mock, mock ');

    expect(providers.map((p) => p.name)).toEqual(['mock']);
  });

  it('builds the auxiliary mock next to the main one', async () => {
    const providers = await load('mock,mock-requests');

    expect(providers.map((p) => [p.name, p.role])).toEqual([
      ['mock', 'primary'],
      ['mock-requests', 'auxiliary'],
    ]);
  });

  it('fails on startup with auxiliary providers only', async () => {
    await expect(load('mock-requests')).rejects.toThrow(
      /PROVIDERS.*not auxiliary/,
    );
  });

  it('breaks only the auxiliary mock with MOCK_REQUESTS_FAULT', async () => {
    process.env['MOCK_REQUESTS_FAULT'] = 'forbidden';
    const [main, auxiliary] = await load('mock,mock-requests');

    await expect(main!.fetch('12345678')).resolves.toMatchObject({
      status: 'found',
    });
    await expect(auxiliary!.fetch('12345678')).resolves.toMatchObject({
      errorClass: 'blocked',
    });
  });

  it('fails on startup for an unknown provider', async () => {
    await expect(load('mock,nope')).rejects.toThrow(/nope/);
  });

  describe('resilience', () => {
    const response: ProviderResponse = {
      status: 'not_found',
      fetchedAt: '2026-01-01T00:00:00.000Z',
    };
    let source: jest.Spied<MockProvider['fetch']>;

    beforeEach(() => {
      jest.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
      source = jest
        .spyOn(MockProvider.prototype, 'fetch')
        .mockResolvedValue(response);
    });
    afterEach(() => {
      source.mockRestore();
      jest.useRealTimers();
    });

    it('asks a source again only when its answer is no longer fresh', async () => {
      const [mock] = await load('mock');

      await mock!.fetch('12345678');
      await mock!.fetch('12345678');
      expect(source).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(mock!.ttl.freshSec * 1000);
      await mock!.fetch('12345678');
      expect(source).toHaveBeenCalledTimes(2);
    });

    it('shares one call between parallel requests', async () => {
      const [mock] = await load('mock');

      await Promise.all([mock!.fetch('12345678'), mock!.fetch('12345678')]);

      expect(source).toHaveBeenCalledTimes(1);
    });

    it('retries once for all parallel requests together', async () => {
      const down = httpFailure(503);
      source.mockResolvedValue(down);
      const [mock] = await load('mock');

      const answers = Promise.all([
        mock!.fetch('12345678'),
        mock!.fetch('12345678'),
      ]);
      await jest.advanceTimersByTimeAsync(RETRY_BASE_DELAY_MS);

      await expect(answers).resolves.toEqual([down, down]);
      expect(source).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['the defaults', {}, 5, 60],
      ['its settings', { BREAKER_FAILURES: '2', BREAKER_PAUSE_SEC: '7' }, 2, 7],
    ])(
      'opens the breaker of a source by %s',
      async (_, settings, failures, pauseSec) => {
        const forbidden = httpFailure(403);
        source.mockResolvedValue(forbidden);
        const [mock] = await load('mock', undefined, settings);

        for (let i = 0; i < failures; i += 1) await mock!.fetch('12345678');
        // Another company: the breaker belongs to the source.
        await expect(mock!.fetch('87654321')).resolves.toEqual(forbidden);
        jest.advanceTimersByTime(pauseSec * 1000 - 1);
        await mock!.fetch('12345678');
        expect(source).toHaveBeenCalledTimes(failures);

        source.mockResolvedValue(response);
        jest.advanceTimersByTime(1);
        await expect(mock!.fetch('12345678')).resolves.toEqual(response);
        expect(source).toHaveBeenCalledTimes(failures + 1);
      },
    );

    it('records a source as down when its breaker opens', async () => {
      jest.spyOn(Logger.prototype, 'warn').mockReturnValue();
      source.mockResolvedValue(httpFailure(503));
      const [mock] = await load('mock', undefined, { BREAKER_FAILURES: '1' });
      sourceTransition.create.mockClear();

      await mock!.fetch('12345678');
      await jest.advanceTimersByTimeAsync(0);

      expect(sourceTransition.create.mock.calls).toEqual([
        [
          {
            data: expect.objectContaining({
              source: 'mock',
              from: 'HEALTHY',
              to: 'DOWN',
              errorClass: 'transient',
            }) as object,
          },
        ],
      ]);
    });

    it('opens after three lookups in a row of the unreachable demo code', async () => {
      source.mockRestore();
      const [mock] = await load('mock');
      async function lookup(code: string) {
        const answer = mock!.fetch(code);
        await jest.advanceTimersByTimeAsync(2 * 500 + RETRY_BASE_DELAY_MS);
        return answer;
      }
      const unreachable = { errorClass: 'transient', reason: 'network' };

      for (let i = 0; i < 3; i += 1) await lookup('99999999');

      await expect(lookup('12345678')).resolves.toMatchObject(unreachable);
      jest.advanceTimersByTime(60_000);
      await expect(lookup('12345678')).resolves.toMatchObject({
        status: 'found',
      });
    });

    it('stops waiting after REQUEST_DEADLINE_MS', async () => {
      source.mockReturnValue(new Promise(() => undefined));
      process.env['REQUEST_DEADLINE_MS'] = '300';
      const [mock] = await load('mock');
      let answer: ProviderResponse | undefined;
      void mock!.fetch('12345678').then((response) => (answer = response));

      await jest.advanceTimersByTimeAsync(300);

      expect(answer).toMatchObject({ reason: 'timeout' });
      await jest.advanceTimersByTimeAsync(
        2 * DEFAULT_PROVIDER_TIMEOUT_MS + RETRY_BASE_DELAY_MS,
      );
    });

    it('keeps the calls over the limit of a source away from it', async () => {
      // Ignores the signal, so the slots are never freed.
      source.mockReturnValue(new Promise(() => undefined));
      const [mock] = await load('mock');
      const codes = Array.from(
        { length: DEFAULT_PROVIDER_CONCURRENCY + 1 },
        (_, i) => String(10_000_000 + i),
      );

      const answers = Promise.all(codes.map((code) => mock!.fetch(code)));
      await jest.advanceTimersByTimeAsync(
        2 * DEFAULT_PROVIDER_TIMEOUT_MS + RETRY_BASE_DELAY_MS,
      );

      expect((await answers).map((answer) => answer.status)).toEqual(
        codes.map(() => 'failed'),
      );
      expect(source).toHaveBeenCalledTimes(DEFAULT_PROVIDER_CONCURRENCY);
    });
  });

  describe('MOCK_FAULT', () => {
    afterEach(() => {
      jest.useRealTimers();
    });

    // The clock is faked after loading: the delays of the mock are the only timers.
    async function ask(fault: string | undefined) {
      const [mock] = await load('mock', fault);
      jest.useFakeTimers();
      const answer: { response?: ProviderResponse } = {};
      void mock!.fetch('12345678').then((response) => {
        answer.response = response;
      });
      return answer;
    }

    it.each([undefined, 'none'])(
      'leaves the mock working for %s',
      async (v) => {
        const answer = await ask(v);

        await jest.advanceTimersByTimeAsync(500);

        expect(answer.response).toMatchObject({ status: 'found' });
      },
    );

    it.each([
      ['server_error', 'transient', 'http', 503],
      ['forbidden', 'blocked', 'auth', 403],
      ['empty', 'bad_content', 'parse', 200],
      ['expired_session', 'bad_content', 'auth', 200],
    ])(
      'breaks the mock with %s',
      async (fault, errorClass, reason, httpStatus) => {
        const answer = await ask(fault);

        // Two slowest answers of the mock and the longest pause between them.
        await jest.advanceTimersByTimeAsync(2 * 500 + RETRY_BASE_DELAY_MS);

        expect(answer.response).toEqual({
          status: 'failed',
          errorClass,
          reason,
          httpStatus,
        });
      },
    );

    it('slows the mock down with slow', async () => {
      const answer = await ask('slow');

      // Slower than the timeout of an attempt, so both attempts give up.
      await jest.advanceTimersByTimeAsync(9999);
      expect(answer.response).toBeUndefined();

      await jest.advanceTimersByTimeAsync(1 + RETRY_BASE_DELAY_MS);
      expect(answer.response).toMatchObject({ reason: 'timeout' });
    });

    it('fails on startup for an unknown value', async () => {
      await expect(load('mock', 'explode')).rejects.toThrow(/MOCK_FAULT/);
    });
  });
});
