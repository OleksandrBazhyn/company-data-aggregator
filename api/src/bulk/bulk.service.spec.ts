import { jest } from '@jest/globals';
import {
  ConflictException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  CompaniesService,
  type CompanyLookup,
} from '../companies/companies.service.js';
import type { CompanyRecorder } from '../companies/company-recorder.js';
import { MetricsService } from '../metrics/metrics.service.js';
import type {
  CompanyDataProvider,
  ProviderResponse,
} from '../providers/provider.interface.js';
import {
  BULK_JOB_TTL_MS,
  BulkService,
  MAX_BULK_CONCURRENCY,
  MAX_BULK_JOBS,
} from './bulk.service.js';

const AT = '2026-01-01T00:00:00.000Z';

const company = (
  code: string,
  changes: Partial<CompanyLookup> = {},
): CompanyLookup => ({
  edrpou: code,
  name: 'Invented LLC',
  supportPartner: 'Demo-support',
  vat: { isPayer: true },
  licenses: [],
  modules: [],
  certificates: [],
  sources: { one: { status: 'found', origin: 'live', fetchedAt: AT } },
  ...changes,
});

const certificate = (
  status: CompanyLookup['certificates'][number]['status'],
  endDate: string | null,
) => ({
  serial: `S-${status}-${endDate}`,
  name: 'Invented certificate',
  type: 'invented',
  crypt: 'SIGN' as const,
  endDate,
  status,
});

/** Lets the lookups which have their answer finish. */
const settle = () => jest.advanceTimersByTimeAsync(0);

describe('BulkService', () => {
  const lookup = jest.fn<CompaniesService['lookup']>();
  let bulk: BulkService;
  /** The calls of `lookup` waiting for an answer, in order of arrival. */
  let waiting: { code: string; answer: (result?: unknown) => void }[];

  const codes = (count: number, from = 10_000_000) =>
    Array.from({ length: count }, (_, i) => String(from + i));
  const holdAnswers = () =>
    lookup.mockImplementation(
      (code) =>
        new Promise((resolve) => {
          waiting.push({ code, answer: () => resolve(company(code)) });
        }),
    );
  const answerNext = async () => {
    waiting.shift()!.answer();
    await settle();
  };

  const room = jest.fn<CompanyRecorder['room']>();
  const serviceOver = (
    companies: CompaniesService,
    providers: CompanyDataProvider[] = [],
  ) =>
    new BulkService(companies, providers, {
      room,
    } as unknown as CompanyRecorder);

  beforeEach(() => {
    room.mockReset();
    room.mockResolvedValue();
    jest.useFakeTimers();
    waiting = [];
    lookup.mockReset();
    lookup.mockImplementation((code) => Promise.resolve(company(code)));
    bulk = serviceOver({ lookup } as unknown as CompaniesService);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('gives a table row for a company', async () => {
    lookup.mockResolvedValue(
      company('12345678', {
        licenses: [
          { externalId: '1', type: 'LOCAL', dealerName: 'A', modules: [] },
          { externalId: '2', type: 'LOCAL', dealerName: 'B', modules: [] },
          { externalId: '3', type: 'LOCAL', dealerName: 'A', modules: [] },
          { externalId: '4', type: 'LOCAL', modules: [] },
        ],
        modules: [{ name: 'base', expiresAt: '2030-01-01', status: 'active' }],
        certificates: [
          certificate('active', '2030-05-01'),
          certificate('expiring', '2026-02-01'),
          certificate('expired', '2020-01-01'),
          certificate('revoked', '2025-01-01'),
          certificate('unknown', null),
        ],
      }),
    );

    const { id } = bulk.create('anna', ['12345678']);
    await settle();

    expect(bulk.get('anna', id)).toEqual({
      id,
      total: 1,
      done: 1,
      state: 'finished',
      results: [
        {
          code: '12345678',
          outcome: 'ok',
          summary: {
            name: 'Invented LLC',
            vatPayer: true,
            certificates: {
              active: 1,
              expiring: 1,
              expired: 1,
              revoked: 1,
              blocked: 0,
              unknown: 1,
            },
            nearestExpiry: '2026-02-01',
            modules: [
              { name: 'base', expiresAt: '2030-01-01', status: 'active' },
            ],
            dealers: ['A', 'B'],
            supportPartner: 'Demo-support',
          },
        },
      ],
    });
  });

  it('shows no stale support partner', async () => {
    bulk = serviceOver({ lookup } as unknown as CompaniesService, [
      { name: 'partner', role: 'auxiliary' } as CompanyDataProvider,
    ]);
    lookup.mockImplementation((code) =>
      Promise.resolve(
        company(code, {
          sources: {
            partner: {
              status: 'found',
              origin: 'stale',
              fetchedAt: AT,
              unavailable: ['supportPartner'],
            },
          },
        }),
      ),
    );

    const { id } = bulk.create('anna', codes(1));
    await settle();

    expect(bulk.get('anna', id).results[0]).toMatchObject({
      outcome: 'ok',
      summary: { supportPartner: null },
    });
  });

  describe('with real answers of sources', () => {
    const source = (
      name: string,
      response: ProviderResponse,
      role: CompanyDataProvider['role'] = 'primary',
    ): CompanyDataProvider => ({
      name,
      categories: ['name'],
      ttl: { freshSec: 0, staleSec: 60 },
      role,
      fetch: () => Promise.resolve(response),
    });
    const found = (
      changes: Partial<Extract<ProviderResponse, { status: 'found' }>> = {},
    ): ProviderResponse => ({
      status: 'found',
      fetchedAt: AT,
      data: { name: 'Invented LLC' },
      ...changes,
    });
    const run = async (...providers: CompanyDataProvider[]) => {
      const companies = new CompaniesService(providers, new MetricsService(), {
        record: () => undefined,
      } as unknown as CompanyRecorder);
      const own = serviceOver(companies, providers);
      const { id } = own.create('anna', ['12345678']);
      await settle();
      return own.get('anna', id).results[0];
    };
    const failure = {
      status: 'failed',
      errorClass: 'transient',
      reason: 'timeout',
    } as const;

    it.each([
      [
        'stale',
        found({ stale: { errorClass: 'transient', reason: 'timeout' } }),
        { problem: 'stale', errorClass: 'transient', error: 'timeout' },
      ],
      [
        'partial',
        found({ unavailable: ['vat'] }),
        { problem: 'partial', unavailable: ['vat'] },
      ],
      [
        'unknown',
        { status: 'unknown', fetchedAt: AT } as const,
        { problem: 'unknown' },
      ],
      [
        'failed',
        failure,
        { problem: 'failed', errorClass: 'transient', error: 'timeout' },
      ],
    ])(
      'counts a %s answer of one source as a failure of the code',
      async (_, response, problem) => {
        const result = await run(
          source('good', found()),
          source('bad', response),
        );

        expect(result).toEqual({
          code: '12345678',
          outcome: 'failed',
          problems: [{ source: 'bad', ...problem }],
        });
      },
    );

    it.each([
      ['failed', failure],
      [
        'stale',
        found({ stale: { errorClass: 'transient', reason: 'timeout' } }),
      ],
    ])(
      'keeps a code ok when only an auxiliary source is %s, and says so',
      async (problem, response) => {
        const result = await run(
          source('good', found()),
          source('extra', response, 'auxiliary'),
        );

        expect(result).toMatchObject({
          outcome: 'ok',
          summary: { name: 'Invented LLC' },
          problems: [{ source: 'extra', problem }],
        });
      },
    );

    it('says which sources failed when none has data', async () => {
      const result = await run(source('one', failure));

      expect(result).toEqual({
        code: '12345678',
        outcome: 'failed',
        problems: [
          {
            source: 'one',
            problem: 'failed',
            errorClass: 'transient',
            error: 'timeout',
          },
        ],
      });
    });

    it('gives a proven absence as not found', async () => {
      const result = await run(
        source('one', { status: 'not_found', fetchedAt: AT }),
      );

      expect(result).toEqual({ code: '12345678', outcome: 'not_found' });
    });
  });

  it('keeps going after a lookup which threw, and copies no text', async () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {
        // Read below.
      });
    lookup.mockRejectedValueOnce(new TypeError('broke at 1234567890'));

    const { id } = bulk.create('anna', ['1234567890', '12345678']);
    await settle();

    expect(bulk.get('anna', id).results).toEqual([
      {
        code: '1234567890',
        outcome: 'failed',
        problems: [{ problem: 'internal' }],
      },
      expect.objectContaining({ code: '12345678', outcome: 'ok' }),
    ]);
    expect(error.mock.calls).toEqual([
      ['A lookup of a bulk search threw: TypeError'],
    ]);
  });

  it('is not slowed by the limit of a fallback, which it does not ask', async () => {
    holdAnswers();
    bulk = serviceOver({ lookup } as unknown as CompaniesService, [
      { role: 'fallback', concurrency: 1 } as CompanyDataProvider,
    ]);

    bulk.create('a', codes(5));
    await settle();

    expect(lookup).toHaveBeenCalledTimes(MAX_BULK_CONCURRENCY);
  });

  it('runs a few lookups at once, over all jobs, and takes turns', async () => {
    holdAnswers();
    const first = codes(5);
    const second = codes(2, 20_000_000);

    bulk.create('anna', first);
    bulk.create('borys', second);
    await settle();
    expect(waiting).toHaveLength(MAX_BULK_CONCURRENCY);

    const asked = waiting.map((call) => call.code);
    while (waiting.length) {
      expect(waiting.length).toBeLessThanOrEqual(MAX_BULK_CONCURRENCY);
      await answerNext();
      asked.push(
        ...waiting.map((c) => c.code).filter((c) => !asked.includes(c)),
      );
    }

    expect(asked).toHaveLength(7);
    // The short list does not wait behind the long one.
    expect(asked.indexOf(second[1])).toBeLessThan(asked.indexOf(first[4]));
    // Partial data counts as a failure, so no fallback is worth asking.
    expect(lookup.mock.calls.map(([, options]) => options)).toEqual(
      lookup.mock.calls.map(() => ({ fallback: false })),
    );
  });

  it.each([
    [[1], 1],
    [[2], 1],
    [[3], 1],
    [[undefined], 2],
    [[100], 2],
    [[100, 1], 1],
  ])(
    'leaves a source of concurrency %j room for other searches',
    async (limits, atOnce) => {
      holdAnswers();
      const providers = limits.map(
        (concurrency, i) =>
          ({
            name: `s${i}`,
            role: 'primary',
            concurrency,
          }) as CompanyDataProvider,
      );
      const own = serviceOver(
        { lookup } as unknown as CompaniesService,
        providers,
      );

      own.create('anna', codes(5));
      own.create('borys', codes(5));
      await settle();

      expect(lookup).toHaveBeenCalledTimes(atOnce);
    },
  );

  it('waits for the recorder of companies before each lookup', async () => {
    let free!: () => void;
    room.mockReturnValue(new Promise((resolve) => (free = resolve)));

    const { id } = bulk.create('anna', codes(3));
    await settle();
    expect(lookup).not.toHaveBeenCalled();

    free();
    await settle();
    expect(bulk.get('anna', id).done).toBe(3);
  });

  it('asks nothing after a shutdown which came while it waited', async () => {
    let free!: () => void;
    room.mockReturnValue(new Promise((resolve) => (free = resolve)));
    bulk.create('anna', codes(3));
    await settle();

    bulk.onModuleDestroy();
    free();
    await settle();

    expect(lookup).not.toHaveBeenCalled();
  });

  it('lets other work run between lookups which answer at once', async () => {
    jest.useRealTimers();
    const { id } = bulk.create('anna', codes(100));

    await new Promise((resolve) => setImmediate(resolve));
    const soFar = bulk.get('anna', id).done;
    bulk.cancel('anna', id);

    expect(soFar).toBeLessThanOrEqual(MAX_BULK_CONCURRENCY);
  });

  it('drops the job which finished longest ago, not the first made', async () => {
    holdAnswers();
    const slow = bulk.create('slow', codes(1));
    const fast = bulk.create('fast', codes(1, 20_000_000));
    await settle();
    waiting.pop()!.answer();
    await settle();
    await answerNext();
    for (let i = 2; i < MAX_BULK_JOBS; i += 1) bulk.create(`u${i}`, codes(1));

    bulk.create('next', codes(1));

    expect(() => bulk.get('fast', fast.id)).toThrow(NotFoundException);
    expect(bulk.get('slow', slow.id).done).toBe(1);
  });

  it('gives the results so far in the order of the codes', async () => {
    holdAnswers();
    const { id } = bulk.create('anna', codes(3));
    await settle();

    waiting.splice(1, 1)[0].answer();
    await settle();
    await answerNext();

    const job = bulk.get('anna', id);
    expect(job).toMatchObject({ total: 3, done: 2, state: 'running' });
    expect(job.results.map((r) => r.code)).toEqual(codes(2));
  });

  it('lets a user have one running job', async () => {
    holdAnswers();
    bulk.create('anna', codes(1));

    expect(() => bulk.create('anna', codes(1))).toThrow(ConflictException);
    bulk.create('borys', codes(1));

    await settle();
    await answerNext();
    bulk.create('anna', codes(1));
  });

  it('shows and cancels a job only to its owner', () => {
    holdAnswers();
    const { id } = bulk.create('anna', codes(1));

    expect(() => bulk.get('borys', id)).toThrow(NotFoundException);
    expect(() => bulk.cancel('borys', id)).toThrow(NotFoundException);
    expect(bulk.get('anna', id).total).toBe(1);
  });

  it('lists the jobs of a user, the newest first', async () => {
    const old = bulk.create('anna', codes(1));
    await settle();
    bulk.create('borys', codes(1));
    holdAnswers();
    const current = bulk.create('anna', codes(3));

    expect(bulk.list('anna')).toEqual([
      { id: current.id, state: 'running', total: 3, done: 0 },
      { id: old.id, state: 'finished', total: 1, done: 1 },
    ]);
    expect(bulk.list('nobody')).toEqual([]);
  });

  it('asks nothing more of a cancelled job, and forgets it', async () => {
    holdAnswers();
    const { id } = bulk.create('anna', codes(10));
    await settle();

    bulk.cancel('anna', id);
    expect(() => bulk.get('anna', id)).toThrow(NotFoundException);
    const next = bulk.create('anna', codes(3, 20_000_000));
    // The lookups already asked keep their places until they end.
    expect(lookup).toHaveBeenCalledTimes(MAX_BULK_CONCURRENCY);

    while (waiting.length) await answerNext();

    expect(lookup).toHaveBeenCalledTimes(MAX_BULK_CONCURRENCY + 3);
    expect(bulk.get('anna', next.id).done).toBe(3);
  });

  it('forgets a finished job an hour after its end', async () => {
    const { id } = bulk.create('anna', codes(1));
    await settle();

    await jest.advanceTimersByTimeAsync(BULK_JOB_TTL_MS - 1);
    expect(bulk.get('anna', id).state).toBe('finished');
    await jest.advanceTimersByTimeAsync(1);

    expect(() => bulk.get('anna', id)).toThrow(NotFoundException);
  });

  it('makes room by dropping the own finished job first', async () => {
    const borys = bulk.create('borys', codes(1));
    await settle();
    const anna = bulk.create('anna', codes(1));
    await settle();
    holdAnswers();
    for (let i = 2; i < MAX_BULK_JOBS; i += 1) bulk.create(`u${i}`, codes(1));

    bulk.create('anna', codes(1));

    expect(() => bulk.get('anna', anna.id)).toThrow(NotFoundException);
    expect(bulk.get('borys', borys.id).done).toBe(1);
    bulk.create('next', codes(1));
    expect(() => bulk.get('borys', borys.id)).toThrow(NotFoundException);
  });

  it('refuses a job when every kept one is running', () => {
    holdAnswers();
    for (let i = 0; i < MAX_BULK_JOBS; i += 1) bulk.create(`u${i}`, codes(1));

    expect(() => bulk.create('anna', codes(1))).toThrow(
      ServiceUnavailableException,
    );
  });

  it('stops at shutdown without waiting for the lookups', async () => {
    holdAnswers();
    bulk.create('anna', codes(10));
    await settle();

    bulk.onModuleDestroy();
    while (waiting.length) await answerNext();

    expect(lookup).toHaveBeenCalledTimes(MAX_BULK_CONCURRENCY);
    expect(() => bulk.create('anna', codes(1))).toThrow(
      ServiceUnavailableException,
    );
    expect(jest.getTimerCount()).toBe(0);
  });
});
