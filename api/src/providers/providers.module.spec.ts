import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { parseEnv } from '../config/env.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { DEFAULT_PROVIDER_CONCURRENCY } from '../resilience/limit-provider.js';
import { RETRY_BASE_DELAY_MS } from '../resilience/retry-provider.js';
import { httpFailure } from './http-failure.js';
import { MockProvider, MockRequestsProvider } from './mock.provider.js';
import {
  COMPANY_PROVIDERS,
  type CompanyDataProvider,
  DEFAULT_PROVIDER_TIMEOUT_MS,
  type ProviderResponse,
} from './provider.interface.js';
import { FIRST_PROBE_DELAY_MS } from './probes.js';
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
const outboxEvent = {
  create: () => Promise.resolve(),
  findMany: () => Promise.resolve([]),
};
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

  const moduleRef = await compile();
  return moduleRef.get(COMPANY_PROVIDERS);
}

function compile(): Promise<TestingModule> {
  return Test.createTestingModule({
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

  it('tells how many calls a source takes at once through its layers', async () => {
    Object.defineProperty(MockProvider.prototype, 'concurrency', {
      value: 1,
      configurable: true,
    });
    try {
      const [mock] = await load('mock');

      expect(mock!.concurrency).toBe(1);
    } finally {
      Reflect.deleteProperty(MockProvider.prototype, 'concurrency');
    }
  });

  it('fails on startup for an unknown provider', async () => {
    await expect(load('mock,nope')).rejects.toThrow(/nope/);
  });

  describe('plugins', () => {
    beforeEach(() => {
      process.env['PLUGINS'] = './test/fixtures/plugin/index.mjs';
    });
    afterEach(() => {
      delete process.env['PLUGINS'];
    });

    it('enables a source of a plugin by PROVIDERS, behind the same layers', async () => {
      const [, plugin] = await load('mock,fixture-registry');

      expect(plugin!.name).toBe('fixture-registry');
      await plugin!.fetch('12345678');
      await expect(plugin!.fetch('12345678')).resolves.toMatchObject({
        status: 'found',
        cached: true,
      });
    });

    it('lists the sources of the plugins among the known ones', async () => {
      await expect(load('nope')).rejects.toThrow(
        /mock, mock-requests, fixture-registry/,
      );
    });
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

  describe('probes', () => {
    const at = '2026-01-01T00:00:00.000Z';
    const empty: ProviderResponse = {
      status: 'found',
      fetchedAt: at,
      data: { licenses: [], certificates: [] },
    };
    const full: ProviderResponse = {
      status: 'found',
      fetchedAt: at,
      data: { name: 'Demo-company' },
    };
    let moduleRef: TestingModule;
    let source: jest.Spied<MockProvider['fetch']>;
    let save: jest.Spied<() => Promise<void>>;

    const changes = () =>
      sourceTransition.create.mock.calls.map(
        ([{ data }]) => (data as { to: string }).to,
      );

    async function start(env: Record<string, string> = {}) {
      Object.assign(process.env, { PROBE_CODE: '12345678', ...env });
      process.env['PROVIDERS'] = 'mock';
      process.env['DATABASE_URL'] = 'postgresql://u:p@localhost:5432/db';
      moduleRef = await compile();
      await moduleRef.init();
      return moduleRef.get<CompanyDataProvider[]>(COMPANY_PROVIDERS)[0]!;
    }

    beforeEach(() => {
      jest.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
      jest.spyOn(Logger.prototype, 'warn').mockReturnValue();
      sourceTransition.create.mockClear();
      save = jest.spyOn(providerSnapshot, 'upsert');
      source = jest
        .spyOn(MockProvider.prototype, 'fetch')
        .mockResolvedValue(empty);
    });

    afterEach(async () => {
      await moduleRef.close();
      jest.restoreAllMocks();
      jest.useRealTimers();
      delete process.env['PROBE_CODE'];
      delete process.env['RECOVERY_QUIET_SEC'];
      delete process.env['PROBE_INTERVAL_MIN'];
      delete process.env['REQUEST_DEADLINE_MS'];
    });

    it.each([
      ['an empty success', empty],
      ['not_found', { status: 'not_found', fetchedAt: at } as const],
    ])('degrades a source which answers %s', async (_, response) => {
      source.mockResolvedValue(response);
      await start();

      await jest.advanceTimersByTimeAsync(FIRST_PROBE_DELAY_MS - 1);
      expect(source).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);

      expect(source.mock.calls).toEqual([['12345678', expect.anything()]]);
      expect(changes()).toEqual(['DEGRADED']);
    });

    it('asks past the cache and keeps nothing of the answer', async () => {
      source.mockResolvedValue(full);
      const provider = await start();
      await provider.fetch('12345678');
      await jest.advanceTimersByTimeAsync(0);
      save.mockClear();

      await jest.advanceTimersByTimeAsync(FIRST_PROBE_DELAY_MS);

      expect(source).toHaveBeenCalledTimes(2);
      expect(save).not.toHaveBeenCalled();
    });

    it('lets no snapshot stand in once a probe finds our key rejected', async () => {
      jest.spyOn(providerSnapshot, 'findUnique').mockResolvedValue({
        data: { name: 'Demo-company' },
        fetchedAt: new Date('2025-12-31T23:00:00Z'),
      } as never);
      source.mockResolvedValue(httpFailure(401));
      const provider = await start({ REQUEST_DEADLINE_MS: '300' });
      await jest.advanceTimersByTimeAsync(FIRST_PROBE_DELAY_MS);
      source.mockReturnValue(new Promise(() => undefined));

      const answer = provider.fetch('87654321');
      await jest.advanceTimersByTimeAsync(300);

      await expect(answer).resolves.toMatchObject({
        status: 'failed',
        reason: 'timeout',
      });
      await jest.advanceTimersByTimeAsync(
        2 * DEFAULT_PROVIDER_TIMEOUT_MS + RETRY_BASE_DELAY_MS,
      );
    });

    it('recovers a source without any traffic', async () => {
      await start({ PROBE_INTERVAL_MIN: '1', RECOVERY_QUIET_SEC: '1' });
      await jest.advanceTimersByTimeAsync(FIRST_PROBE_DELAY_MS);
      source.mockResolvedValue(full);

      await jest.advanceTimersByTimeAsync(2 * 60_000);
      expect(changes()).toEqual(['DEGRADED']);
      await jest.advanceTimersByTimeAsync(60_000);

      expect(changes()).toEqual(['DEGRADED', 'HEALTHY']);
    });

    it('neither asks nor signs in to a source left out of PROVIDERS', async () => {
      const fetch = jest.spyOn(MockRequestsProvider.prototype, 'fetch');
      const signIn = jest.spyOn(MockRequestsProvider.prototype, 'signIn');
      source.mockResolvedValue(full);
      const provider = await start({ PROBE_INTERVAL_MIN: '1' });

      await provider.fetch('12345678');
      await jest.advanceTimersByTimeAsync(FIRST_PROBE_DELAY_MS + 60_000);

      expect(source).toHaveBeenCalledTimes(3);
      expect(fetch).not.toHaveBeenCalled();
      expect(signIn).not.toHaveBeenCalled();
    });

    it('asks nothing without a probe code', async () => {
      await start({ PROBE_CODE: '' });

      await jest.advanceTimersByTimeAsync(2 * 60 * 60_000);

      expect(source).not.toHaveBeenCalled();
    });

    it('stops on shutdown', async () => {
      await start({ PROBE_INTERVAL_MIN: '1' });
      await jest.advanceTimersByTimeAsync(FIRST_PROBE_DELAY_MS);

      await moduleRef.close();
      await jest.advanceTimersByTimeAsync(60 * 60_000);

      expect(source).toHaveBeenCalledTimes(1);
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
