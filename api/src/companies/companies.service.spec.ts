import { jest } from '@jest/globals';
import { BadGatewayException, Logger, NotFoundException } from '@nestjs/common';
import { MetricsService } from '../metrics/metrics.service.js';
import { FallbackContent } from '../providers/fallback-content.js';
import { MockProvider } from '../providers/mock.provider.js';
import type {
  CompanyDataProvider,
  ProviderResponse,
  ProviderResult,
} from '../providers/provider.interface.js';
import { CompaniesService } from './companies.service.js';
import type { CompanyRecorder } from './company-recorder.js';
import type { CompanyRecord } from './company-store.js';

const CODE = '12345678';
const fetchedAt = '2026-12-12T00:00:00.000Z';
// Far enough from today that the statuses do not depend on when the test runs.
const PAST = '2000-01-01';
const FUTURE = '2999-01-01';

const found = (data: ProviderResult): ProviderResponse => ({
  status: 'found',
  data,
  fetchedAt,
});
const notFound: ProviderResponse = { status: 'not_found', fetchedAt };
const unknown: ProviderResponse = { status: 'unknown', fetchedAt };
const failed: ProviderResponse = {
  status: 'failed',
  errorClass: 'transient',
  reason: 'network',
};

const fake = (
  name: string,
  response: ProviderResponse,
): CompanyDataProvider => ({
  name,
  categories: ['name', 'licenses', 'certificates', 'vat'],
  ttl: { freshSec: 1, staleSec: 1 },
  role: 'primary',
  fetch: () => Promise.resolve(response),
});

const broken: CompanyDataProvider = {
  ...fake('broken', failed),
  fetch: () => Promise.reject(new Error('bug in the provider')),
};

const service = (
  providers: CompanyDataProvider[],
  record: (entry: CompanyRecord) => void = () => {},
) =>
  new CompaniesService(providers, new MetricsService(), {
    record,
  } as CompanyRecorder);

const lookup = (...providers: CompanyDataProvider[]) =>
  service(providers).lookup(CODE);

describe('CompaniesService.lookup', () => {
  describe('when there is no data', () => {
    it('answers 404 if every source says not_found', async () => {
      await expect(
        lookup(fake('a', notFound), fake('b', notFound)),
      ).rejects.toThrow(NotFoundException);
    });

    // We cannot claim the company does not exist while a source is silent.
    it.each([
      ['failed', failed],
      ['unknown', unknown],
    ])('answers 502 if one source is %s', async (_, response) => {
      await expect(
        lookup(fake('a', notFound), fake('b', response)),
      ).rejects.toThrow(BadGatewayException);
    });

    it('answers 502 if a source rejects', async () => {
      await expect(lookup(broken)).rejects.toThrow(BadGatewayException);
    });
  });

  it.each([true, false])(
    'passes refresh=%s to the providers',
    async (refresh) => {
      const fetch = jest
        .fn<CompanyDataProvider['fetch']>()
        .mockResolvedValue(found({}));

      await service([{ ...fake('a', unknown), fetch }]).lookup(CODE, {
        refresh,
      });

      expect(fetch).toHaveBeenCalledWith(
        CODE,
        expect.objectContaining({ refresh }),
      );
    },
  );

  describe('when a source never answers', () => {
    // Ignores the signal on purpose: the deadline must not depend on the provider.
    const hanging: CompanyDataProvider = {
      ...fake('hanging', failed),
      fetch: () => new Promise<ProviderResponse>(() => undefined),
    };

    beforeEach(() => {
      jest.useFakeTimers();
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it('stops waiting after the deadline and keeps the other answers', async () => {
      let result: unknown = 'still waiting';
      void lookup(fake('a', found({ name: 'ok' })), hanging).then((r) => {
        result = r;
      });

      await jest.advanceTimersByTimeAsync(5000);

      expect(result).toMatchObject({
        name: 'ok',
        sources: {
          a: { status: 'found' },
          hanging: {
            status: 'failed',
            errorClass: 'transient',
            error: 'timeout',
          },
        },
      });
    });

    it.each([
      ['shorter', 100],
      ['longer', 30_000],
    ])(
      'waits exactly as long as a provider with a %s timeout asks',
      async (_, timeoutMs) => {
        let signal: AbortSignal | undefined;
        const slow: CompanyDataProvider = {
          ...hanging,
          timeoutMs,
          fetch: (_code, options) => {
            signal = options?.signal;
            return new Promise<ProviderResponse>(() => undefined);
          },
        };
        let result: unknown = 'still waiting';
        void lookup(fake('a', found({})), slow).then((r) => {
          result = r;
        });

        await jest.advanceTimersByTimeAsync(timeoutMs - 1);
        expect(result).toBe('still waiting');
        expect(signal?.aborted).toBe(false);

        await jest.advanceTimersByTimeAsync(1);
        expect(result).toMatchObject({
          sources: { hanging: { status: 'failed', error: 'timeout' } },
        });
        expect(signal?.aborted).toBe(true);
      },
    );

    it('sees a slowed down mock as a transient timeout', async () => {
      let result: unknown = 'still waiting';
      void lookup(
        fake('a', found({})),
        new MockProvider({ fault: 'slow' }),
      ).then((r) => {
        result = r;
      });

      await jest.advanceTimersByTimeAsync(5000);

      expect(result).toMatchObject({
        sources: {
          mock: {
            status: 'failed',
            errorClass: 'transient',
            error: 'timeout',
          },
        },
      });
      expect(jest.getTimerCount()).toBe(0);
    });

    it('leaves no timer behind when the source answers in time', async () => {
      await lookup(fake('a', found({})));

      expect(jest.getTimerCount()).toBe(0);
    });
  });

  describe('with an auxiliary source', () => {
    const certificate = {
      serial: '1',
      name: 'Тестовий Підписант',
      type: 'Підпис',
      crypt: 'SIGN' as const,
      status: 'ACTIVE' as const,
      startDate: '2020-01-10',
      endDate: FUTURE,
    };
    const requests = found({
      certificateRequests: [
        {
          person: certificate.name,
          submittedAt: '2020-01-09',
          phone: '+380000000000',
        },
      ],
    });
    const main = fake('a', found({ certificates: [certificate] }));
    const auxiliary = (response: ProviderResponse): CompanyDataProvider => ({
      ...fake('aux', response),
      categories: ['certificateRequests'],
      role: 'auxiliary',
    });
    const stale: ProviderResponse = {
      ...requests,
      stale: { errorClass: 'transient', reason: 'network' },
    } as ProviderResponse;

    it('fills in the certificates, but returns no requests', async () => {
      const result = await lookup(main, auxiliary(requests));

      expect(result.certificates).toEqual([
        { ...certificate, status: 'active', phone: '+380000000000' },
      ]);
      expect(result).not.toHaveProperty('certificateRequests');
      expect(result.sources['aux']).toEqual({
        status: 'found',
        origin: 'live',
        fetchedAt,
      });
    });

    it.each([
      ['failed', failed],
      ['unknown', unknown],
      ['not_found', notFound],
    ])('answers without the details if it is %s', async (status, response) => {
      const result = await lookup(main, auxiliary(response));

      expect(result.certificates).toEqual([
        { ...certificate, status: 'active' },
      ]);
      expect(result.sources['aux']).toMatchObject({ status });
    });

    it('survives an auxiliary source that rejects', async () => {
      const result = await lookup(main, { ...broken, role: 'auxiliary' });

      expect(result.certificates).toHaveLength(1);
    });

    it.each([
      ['a request without a person', [{ submittedAt: '2020-01-09' }]],
      ['not a list', { person: certificate.name }],
      ['a list of nulls', [null]],
    ])('answers without the details if it gives %s', async (_, broken) => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockReturnValue();

      const result = await lookup(
        main,
        auxiliary(found({ certificateRequests: broken as never })),
      );

      expect(result.certificates).toEqual([
        { ...certificate, status: 'active' },
      ]);
      expect(warn.mock.calls).toEqual([
        ['Provider "aux" gave 1 unreadable certificate requests'],
      ]);
      warn.mockRestore();
    });

    it('prefers a live contact to a stale one of the same filing time', async () => {
      const filed = (phones: (string | undefined)[]): ProviderResponse =>
        found({
          certificateRequests: phones.map((phone, i) => ({
            person: certificate.name,
            submittedAt: i === 0 ? '2020-01-09' : '2019-01-01',
            phone,
          })),
        });

      const result = await lookup(
        main,
        {
          ...auxiliary({
            ...filed([undefined, 'stale-phone']),
            stale: { errorClass: 'transient', reason: 'network' },
          } as ProviderResponse),
          name: 'old',
        },
        auxiliary(filed([undefined, 'live-phone'])),
      );

      expect(result.certificates).toMatchObject([{ phone: 'live-phone' }]);
    });

    it('takes nothing but requests from it', async () => {
      const result = await lookup(
        fake('a', found({})),
        auxiliary(
          found({
            name: 'Other',
            vat: { isPayer: true },
            certificates: [certificate],
          }),
        ),
      );

      expect(result).toMatchObject({
        name: null,
        vat: null,
        certificates: [],
      });
    });

    it('uses stale requests, marked in the sources', async () => {
      const result = await lookup(main, auxiliary(stale));

      expect(result.certificates).toMatchObject([{ phone: '+380000000000' }]);
      expect(result.sources['aux']).toMatchObject({ origin: 'stale' });
    });

    it('drops stale requests for a consumer that takes no stale data', async () => {
      const result = await service([main, auxiliary(stale)]).lookup(CODE, {
        stale: false,
      });

      expect(result.certificates[0]).not.toHaveProperty('phone');
      expect(result.sources['aux']).toMatchObject({ status: 'failed' });
    });

    it.each([
      ['found', requests],
      ['failed', failed],
    ])('does not let it, %s, turn a 404 into another answer', async (_, r) => {
      await expect(lookup(fake('a', notFound), auxiliary(r))).rejects.toThrow(
        NotFoundException,
      );
    });

    it.each([
      ['found', requests],
      ['not_found', notFound],
    ])('does not let it, %s, turn a 502 into another answer', async (_, r) => {
      await expect(lookup(fake('a', failed), auxiliary(r))).rejects.toThrow(
        BadGatewayException,
      );
    });

    it('proves nothing when it is the only source', async () => {
      await expect(lookup(auxiliary(notFound))).rejects.toThrow(
        BadGatewayException,
      );
    });
  });

  describe('when at least one source has data', () => {
    const name = 'Демо-компанія';

    it('returns it and reports the state of every source', async () => {
      const result = await lookup(
        fake('a', found({ name })),
        fake('b', failed),
        fake('c', notFound),
      );

      expect(result.edrpou).toBe(CODE);
      expect(result.name).toBe(name);
      expect(result.sources).toEqual({
        a: { status: 'found', origin: 'live', fetchedAt },
        b: { status: 'failed', errorClass: 'transient', error: 'network' },
        c: { status: 'not_found', origin: 'live', fetchedAt },
      });
    });

    it('survives a source that rejects', async () => {
      const result = await lookup(fake('a', found({ name })), broken);

      expect(result.name).toBe(name);
      expect(result.sources['broken']).toEqual({
        status: 'failed',
        errorClass: 'bad_content',
        error: 'parse',
      });
    });

    it.each(['transient', 'blocked', 'bad_content', 'our_fault'] as const)(
      'reports the %s class of a failure, but not its HTTP status',
      async (errorClass) => {
        const result = await lookup(
          fake('a', found({ name })),
          fake('b', {
            status: 'failed',
            errorClass,
            reason: 'http',
            httpStatus: 418,
          }),
        );

        expect(result.sources['b']).toEqual({
          status: 'failed',
          errorClass,
          error: 'http',
        });
      },
    );

    it('reports the categories a source could not answer', async () => {
      const result = await lookup(
        fake('a', {
          status: 'found',
          data: { name },
          fetchedAt,
          unavailable: ['vat'],
        }),
      );

      expect(result.sources['a']).toEqual({
        status: 'found',
        origin: 'partial',
        fetchedAt,
        unavailable: ['vat'],
      });
    });

    it('marks stale data with its time and the failure behind it', async () => {
      const result = await lookup(
        fake('a', {
          status: 'found',
          data: { name },
          fetchedAt,
          stale: { errorClass: 'blocked', reason: 'auth' },
        }),
      );

      expect(result.name).toBe(name);
      expect(result.sources['a']).toEqual({
        status: 'found',
        origin: 'stale',
        fetchedAt,
        errorClass: 'blocked',
        error: 'auth',
      });
    });

    it('marks what came from the cache, not_found included', async () => {
      const result = await lookup(
        fake('a', { ...found({ name }), cached: true }),
        fake('b', { ...notFound, cached: true }),
        fake('c', unknown),
      );

      expect(result.sources).toEqual({
        a: { status: 'found', origin: 'cache', fetchedAt },
        b: { status: 'not_found', origin: 'cache', fetchedAt },
        c: { status: 'unknown' },
      });
    });

    describe('for a consumer that takes no stale data', () => {
      const old: ProviderResponse = {
        status: 'found',
        data: { name: 'Old', vat: { isPayer: false } },
        fetchedAt,
        stale: { errorClass: 'blocked', reason: 'auth' },
      };
      const without = (...providers: CompanyDataProvider[]) =>
        service(providers).lookup(CODE, {
          stale: false,
        });

      it('reports the failure behind it and drops the data', async () => {
        const result = await without(fake('a', old), fake('b', found({})));

        expect(result).toMatchObject({ name: null, vat: null });
        expect(result.sources['a']).toEqual({
          status: 'failed',
          errorClass: 'blocked',
          error: 'auth',
        });
      });

      it.each([
        ['nothing else is there', []],
        ['the rest is not_found', [fake('b', notFound)]],
      ])('answers 502 when %s', async (_, others) => {
        await expect(without(fake('a', old), ...others)).rejects.toThrow(
          BadGatewayException,
        );
      });

      it('takes a fresh answer from the cache', async () => {
        const result = await without(
          fake('a', { ...found({ name }), cached: true }),
        );

        expect(result.sources['a']).toMatchObject({ origin: 'cache' });
      });
    });

    it('prefers live data to stale data for the name and VAT', async () => {
      const result = await lookup(
        fake('old', {
          status: 'found',
          data: { name: 'Old', vat: { isPayer: false } },
          fetchedAt,
          stale: { errorClass: 'transient', reason: 'http' },
        }),
        fake('live', found({ name, vat: { isPayer: true } })),
      );

      expect(result).toMatchObject({ name, vat: { isPayer: true } });
    });

    it('takes the name from the source that knows it', async () => {
      const result = await lookup(
        fake('a', found({})),
        fake('b', found({ name })),
      );

      expect(result.name).toBe(name);
    });

    it('returns empty values for what nobody knows', async () => {
      const result = await lookup(fake('a', found({})));

      expect(result).toMatchObject({
        name: null,
        vat: null,
        licenses: [],
        modules: [],
        certificates: [],
      });
    });

    it('merges licenses and dedupes their modules', async () => {
      const license = (externalId: string, expiresAt: string) => ({
        externalId,
        type: 'LOCAL' as const,
        modules: [{ name: 'reports', expiresAt }],
      });

      const result = await lookup(
        fake('a', found({ licenses: [license('1', PAST)] })),
        fake('b', found({ licenses: [license('2', FUTURE)] })),
      );

      expect(result.licenses.map((l) => l.externalId)).toEqual(['1', '2']);
      expect(result.modules).toEqual([
        { name: 'reports', expiresAt: FUTURE, status: 'active' },
      ]);
    });

    describe('when a source sends a malformed date', () => {
      const BAD = '31.12.2027';
      const withModules = (...dates: string[]) =>
        found({
          licenses: [
            {
              externalId: '1',
              type: 'LOCAL',
              modules: dates.map((expiresAt) => ({ name: 'x', expiresAt })),
            },
          ],
        });

      it('returns the module with status unknown', async () => {
        const result = await lookup(fake('a', withModules(BAD)));

        expect(result.modules).toEqual([
          { name: 'x', expiresAt: BAD, status: 'unknown' },
        ]);
      });

      it.each([
        [BAD, FUTURE],
        [FUTURE, BAD],
      ])('prefers a valid date of the same module (%s, %s)', async (a, b) => {
        const result = await lookup(fake('a', withModules(a, b)));

        expect(result.modules).toEqual([
          { name: 'x', expiresAt: FUTURE, status: 'active' },
        ]);
      });

      it.each([
        ['ACTIVE' as const, 'unknown'],
        ['REVOKED' as const, 'revoked'],
      ])('gives a %s certificate the status %s', async (status, expected) => {
        const result = await lookup(
          fake(
            'a',
            found({
              certificates: [
                {
                  serial: '1',
                  name: 'Тестовий Підписант',
                  type: 'Підпис',
                  crypt: 'SIGN',
                  status,
                  endDate: BAD,
                },
              ],
            }),
          ),
        );

        expect(result.certificates).toMatchObject([
          { endDate: BAD, status: expected },
        ]);
      });
    });

    it('adds a status to every certificate', async () => {
      const certificate = (serial: string, endDate: string | null) => ({
        serial,
        name: 'Тестовий Підписант',
        type: 'Підпис',
        crypt: 'SIGN' as const,
        status: 'ACTIVE' as const,
        endDate,
      });

      const result = await lookup(
        fake(
          'a',
          found({
            certificates: [
              certificate('old', PAST),
              certificate('new', FUTURE),
              certificate('no-date', null),
            ],
            vat: { isPayer: false },
          }),
        ),
      );

      expect(result.certificates.map((c) => [c.serial, c.status])).toEqual([
        ['old', 'expired'],
        ['new', 'active'],
        ['no-date', 'unknown'],
      ]);
      expect(result.vat).toEqual({ isPayer: false });
    });
  });
});

// What is stored outlives the answer, so only fresh data of a live call is (D-19).
describe('What CompaniesService.lookup records', () => {
  const certificate = (serial: string) => ({
    serial,
    name: 'Тестовий Підписант',
    type: 'Підпис',
    crypt: 'SIGN' as const,
    status: 'ACTIVE' as const,
    startDate: '2026-01-10',
    endDate: FUTURE,
  });

  async function recorded(...providers: CompanyDataProvider[]) {
    const records: CompanyRecord[] = [];
    await service(providers, (entry) => records.push(entry))
      .lookup(CODE)
      .catch(() => undefined);
    return records;
  }

  it('records what each source said, under its name', async () => {
    const data = {
      name: 'Демо-компанія',
      vat: { isPayer: false },
      certificates: [certificate('a-1')],
    };
    const other = { certificates: [certificate('b-1')] };

    expect(
      await recorded(fake('a', found(data)), fake('b', found(other))),
    ).toEqual([
      { code: CODE, source: 'a', fetchedAt, data },
      { code: CODE, source: 'b', fetchedAt, data: other },
    ]);
  });

  it('records the certificates as enriched, but no requests', async () => {
    const auxiliary: CompanyDataProvider = {
      ...fake(
        'aux',
        found({
          certificateRequests: [
            {
              person: 'Тестовий Підписант',
              submittedAt: '2026-01-01',
              phone: '+380000000000',
            },
          ],
        }),
      ),
      role: 'auxiliary',
    };

    const records = await recorded(
      fake('a', found({ certificates: [certificate('a-1')] })),
      fake('b', found({ certificates: [certificate('b-1')] })),
      auxiliary,
    );

    expect(records.map((r) => [r.source, r.data.certificates])).toMatchObject([
      ['a', [{ serial: 'a-1', phone: '+380000000000' }]],
      ['b', [{ serial: 'b-1', phone: '+380000000000' }]],
    ]);
    expect(records.some((r) => 'certificateRequests' in r.data)).toBe(false);
  });

  // Contacts of an earlier time must not pass for what was just said.
  it('does not record what only stale requests tell', async () => {
    const requests = found({
      certificateRequests: [
        {
          person: 'Тестовий Підписант',
          submittedAt: '2026-01-01',
          phone: '+380000000000',
          ipn: '0000000000',
          adminReg: 'Демо-адміністратор',
        },
      ],
    }) as Extract<ProviderResponse, { status: 'found' }>;
    const auxiliary: CompanyDataProvider = {
      ...fake('aux', {
        ...requests,
        stale: { errorClass: 'transient', reason: 'network' },
      }),
      role: 'auxiliary',
    };
    const records: CompanyRecord[] = [];

    const response = await service(
      [fake('a', found({ certificates: [certificate('a-1')] })), auxiliary],
      (entry) => records.push(entry),
    ).lookup(CODE);

    expect(response.certificates[0]).toHaveProperty('phone');
    expect(records[0]?.data.certificates).toEqual([certificate('a-1')]);
  });

  // Otherwise the stored name would change with whichever source was asked.
  it('records the name the response gives, not the own one', async () => {
    const cached = {
      ...found({ name: 'Демо-перша' }),
      cached: true,
    } as ProviderResponse;

    const records = await recorded(
      fake('a', cached),
      fake('b', found({ name: 'Демо-друга' })),
      fake('c', found({ vat: { isPayer: false } })),
    );

    expect(records.map((r) => [r.source, r.data.name])).toEqual([
      ['b', 'Демо-перша'],
      ['c', undefined],
    ]);
  });

  it.each([
    ['cached', { ...found({ name: 'x' }), cached: true }],
    [
      'stale',
      {
        ...found({ name: 'x' }),
        stale: { errorClass: 'transient', reason: 'network' },
      },
    ],
    ['not_found', notFound],
    ['unknown', unknown],
    ['failed', failed],
  ] as [string, ProviderResponse][])(
    'records nothing of a %s answer',
    async (_, response) => {
      expect(await recorded(fake('a', response))).toEqual([]);
    },
  );

  it('leaves out the categories a partial answer could not give', async () => {
    const records = await recorded(
      fake('a', {
        status: 'found',
        fetchedAt,
        data: { name: 'Демо-компанія', licenses: [], vat: { isPayer: false } },
        unavailable: ['licenses', 'vat'],
      }),
    );

    expect(records.map((r) => r.data)).toEqual([{ name: 'Демо-компанія' }]);
  });
});

describe('CompaniesService.lookup with a fallback', () => {
  const certificate = (serial: string, status = 'ACTIVE' as const) => ({
    serial,
    name: 'Holder',
    type: 'Key',
    crypt: 'UNKNOWN' as const,
    status,
    endDate: FUTURE,
  });
  const spare = (response: ProviderResponse) => {
    const fetch = jest
      .fn<CompanyDataProvider['fetch']>()
      .mockResolvedValue(response);
    const provider: CompanyDataProvider = {
      ...fake('spare', response),
      categories: ['certificates'],
      role: 'fallback',
      standsInFor: 'a',
      fetch,
    };
    // Behind the layer which every fallback has.
    return { provider: new FallbackContent(provider, undefined), fetch };
  };
  const listed = found({ certificates: [certificate('1')] });

  it.each<[string, ProviderResponse]>([
    ['live', found({ name: 'Company' })],
    [
      'cached',
      { ...(found({ name: 'Company' }) as object), cached: true } as never,
    ],
    [
      'stale',
      {
        ...(found({ name: 'Company' }) as object),
        stale: { errorClass: 'transient', reason: 'network' },
      } as never,
    ],
    ['not_found', notFound],
    ['unknown', unknown],
    [
      'our_fault',
      { status: 'failed', errorClass: 'our_fault', reason: 'auth' },
    ],
    [
      'refused a snapshot by the layers below',
      { ...failed, noStandIn: true } as ProviderResponse,
    ],
  ])('does not ask it when the source is %s', async (_, response) => {
    const { provider, fetch } = spare(listed);

    await lookup(fake('a', response), provider).catch(() => undefined);

    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['transient', 'blocked', 'bad_content'] as const)(
    'gives its list as partial after a %s failure',
    async (errorClass) => {
      const { provider } = spare(listed);

      const result = await lookup(
        fake('a', { status: 'failed', errorClass, reason: 'http' }),
        provider,
      );

      expect(result.certificates.map((c) => c.serial)).toEqual(['1']);
      expect(result.sources).toEqual({
        a: { status: 'failed', errorClass, error: 'http' },
        spare: {
          status: 'found',
          origin: 'partial',
          fetchedAt,
          unavailable: ['name', 'licenses', 'vat'],
        },
      });
    },
  );

  it('asks it when the consumer refuses the stale answer', async () => {
    const { provider } = spare(listed);
    const stale = {
      ...(found({ name: 'Company' }) as object),
      stale: { errorClass: 'transient', reason: 'network' },
    } as ProviderResponse;

    const result = await service([fake('a', stale), provider]).lookup(CODE, {
      stale: false,
    });

    expect(result.name).toBeNull();
    expect(result.sources['spare']).toMatchObject({ origin: 'partial' });
  });

  it.each([true, false])(
    'is partial also when cached=%s and nothing is missing',
    async (cached) => {
      const { provider } = spare({
        ...(listed as object),
        ...(cached && { cached }),
      } as ProviderResponse);

      const result = await lookup(
        { ...fake('a', failed), categories: ['certificates'] },
        provider,
      );

      expect(result.sources['spare']).toEqual({
        status: 'found',
        origin: 'partial',
        fetchedAt,
      });
    },
  );

  it('does not let a certificate pass for a valid one', async () => {
    const { provider } = spare(
      found({
        certificates: [
          certificate('1'),
          { ...certificate('2'), status: 'UNKNOWN', endDate: PAST },
        ],
      }),
    );

    const result = await lookup(fake('a', failed), provider);

    expect(result.certificates.map((c) => c.status)).toEqual([
      'unknown',
      'expired',
    ]);
  });

  it('gives no certificate twice', async () => {
    const { provider } = spare(
      found({
        certificates: [certificate('1'), certificate('2'), certificate('2')],
      }),
    );

    const result = await lookup(
      fake('a', failed),
      fake('b', found({ certificates: [certificate('1')] })),
      provider,
    );

    expect(result.certificates.map((c) => [c.serial, c.status])).toEqual([
      ['1', 'active'],
      ['2', 'unknown'],
    ]);
  });

  it.each<[string, ProviderResponse]>([
    ['not_found', notFound],
    ['an empty list', found({ certificates: [] })],
  ])('proves nothing with %s', async (_, response) => {
    const { provider } = spare(response);

    const work = lookup(fake('a', failed), provider);

    await expect(work).rejects.toMatchObject({
      sources: {
        a: { status: 'failed' },
        spare: { status: 'unknown' },
      },
    });
  });

  it('answers 502 when both fail', async () => {
    const { provider } = spare(failed);

    await expect(lookup(fake('a', failed), provider)).rejects.toThrow(
      BadGatewayException,
    );
  });

  it('does not ask it when the caller takes no partial data', async () => {
    const { provider, fetch } = spare(listed);

    await expect(
      service([fake('a', failed), provider]).lookup(CODE, { fallback: false }),
    ).rejects.toMatchObject({ sources: { a: { status: 'failed' } } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('passes a refresh on to it', async () => {
    const { provider, fetch } = spare(listed);

    await service([fake('a', failed), provider]).lookup(CODE, {
      refresh: true,
    });

    expect(fetch).toHaveBeenCalledWith(
      CODE,
      expect.objectContaining({ refresh: true }),
    );
  });

  it('leaves the requests of the other certificates to them', async () => {
    const issued = (serial: string) => ({
      ...certificate(serial),
      startDate: '2026-01-10',
    });
    const request = (adminReg: string, submittedTime: string) => ({
      person: 'Holder',
      submittedAt: '2026-01-01',
      submittedTime,
      adminReg,
    });
    const requests: CompanyDataProvider = {
      ...fake(
        'requests',
        found({
          certificateRequests: [
            request('first', '10:00'),
            request('second', '11:00'),
          ],
        }),
      ),
      role: 'auxiliary',
    };
    const record = jest.fn<(entry: CompanyRecord) => void>();
    const { provider } = spare(found({ certificates: [issued('1')] }));

    const result = await service(
      [
        fake('a', failed),
        fake('b', found({ certificates: [issued('2')] })),
        requests,
        provider,
      ],
      record,
    ).lookup(CODE);

    expect(result.certificates.map((c) => [c.serial, c.adminReg])).toEqual([
      // As if there were no fallback list.
      ['2', 'first'],
      ['1', 'first'],
    ]);
    expect(record.mock.calls[0]![0]).toMatchObject({
      source: 'b',
      data: { certificates: [{ serial: '2', adminReg: 'first' }] },
    });
  });

  it('records nothing of it', async () => {
    const record = jest.fn<(entry: CompanyRecord) => void>();
    const { provider } = spare(listed);

    await service(
      [
        fake('a', failed),
        fake('b', found({ certificates: [certificate('3')] })),
        provider,
      ],
      record,
    ).lookup(CODE);

    expect(record.mock.calls).toEqual([
      [
        {
          code: CODE,
          source: 'b',
          fetchedAt,
          data: { certificates: [certificate('3')] },
        },
      ],
    ]);
  });
});

describe('CompaniesService.lookup with a remembered auxiliary answer', () => {
  const NOW = new Date('2026-06-20T12:00:00.000Z');
  const ANSWERED = '2026-06-15T10:00:00.000Z';
  const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

  const certificate = (
    serial: string,
    startDate: string | undefined = '2026-06-10',
    status: 'ACTIVE' | 'REVOKED' = 'ACTIVE',
  ) => ({
    serial,
    name: 'Holder',
    type: 'T',
    crypt: 'SIGN' as const,
    status,
    startDate,
    endDate: FUTURE,
  });
  const requests = (phone: string) => ({
    certificateRequests: [
      { person: 'Holder', submittedAt: '2026-06-01', phone },
    ],
  });
  const listed = (...certificates: ReturnType<typeof certificate>[]) =>
    fake('a', found({ certificates }));

  function auxiliary(
    remembered: { data: ProviderResult; fetchedAt: string } | undefined = {
      data: requests('remembered'),
      fetchedAt: ANSWERED,
    },
    cached?: ProviderResponse,
  ) {
    const fetch = jest.fn<CompanyDataProvider['fetch']>().mockResolvedValue(
      cached ?? {
        status: 'found',
        data: requests('asked'),
        fetchedAt: NOW.toISOString(),
      },
    );
    const peek = jest.fn(() =>
      cached?.status === 'found' ? cached : undefined,
    );
    const stands = jest.fn(() => true);
    const recall = jest.fn(() =>
      Promise.resolve(remembered && { ...remembered, stands }),
    );
    const provider = {
      ...fake('requests', unknown),
      role: 'auxiliary' as const,
      fetch,
      peek,
      recall,
    };
    return { provider, fetch, recall, stands };
  }

  const ask = (
    providers: CompanyDataProvider[],
    options?: Parameters<CompaniesService['lookup']>[1],
    record: (entry: CompanyRecord) => void = () => {},
  ) =>
    new CompaniesService(
      providers,
      new MetricsService(),
      { record } as CompanyRecorder,
      MAX_AGE_MS,
    ).lookup(CODE, options);

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('is not asked when it has already answered about every certificate', async () => {
    const { provider, fetch } = auxiliary();

    const result = await ask([listed(certificate('1')), provider]);

    expect(fetch).not.toHaveBeenCalled();
    expect(result.certificates).toMatchObject([
      { serial: '1', phone: 'remembered' },
    ]);
    expect(result.sources.requests).toEqual({
      status: 'found',
      origin: 'cache',
      fetchedAt: ANSWERED,
    });
  });

  it('still gives the status the list says now', async () => {
    const { provider, fetch } = auxiliary();

    const result = await ask([
      listed(certificate('1', '2026-06-10', 'REVOKED')),
      provider,
    ]);

    expect(fetch).not.toHaveBeenCalled();
    expect(result.certificates).toMatchObject([
      { serial: '1', status: 'revoked', phone: 'remembered' },
    ]);
  });

  it.each([
    ['issued after its answer', '2026-06-18'],
    ['issued on the day of its answer', '2026-06-15'],
    ['without an issue date', ''],
    ['with a malformed issue date', '10.06.2026'],
  ])('is asked for a new certificate %s', async (_, startDate) => {
    const { provider, fetch } = auxiliary();

    const result = await ask([
      listed(certificate('1'), certificate('2', startDate)),
      provider,
    ]);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.certificates.map((c) => c.serial)).toEqual(['1', '2']);
    expect(result.sources.requests).toMatchObject({ origin: 'live' });
  });

  it.each([
    ['is older than allowed', requests('p'), '2026-05-01T00:00:00.000Z'],
    ['holds no requests', { certificateRequests: [] }, ANSWERED],
    ['holds nothing readable', {}, ANSWERED],
  ])('is asked when what is remembered %s', async (_, data, at) => {
    const { provider, fetch } = auxiliary({ data, fetchedAt: at });

    await ask([listed(certificate('1')), provider]);

    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('is asked when nothing is remembered', async () => {
    const { provider, fetch, recall } = auxiliary();
    recall.mockResolvedValue(undefined);

    await ask([listed(certificate('1')), provider]);

    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('is asked along with the list, not after it, when nothing is remembered', async () => {
    const { provider, fetch, recall } = auxiliary();
    recall.mockResolvedValue(undefined);
    const silent: CompanyDataProvider = {
      ...fake('a', failed),
      fetch: () => new Promise<ProviderResponse>(() => undefined),
    };

    void ask([silent, provider]).catch(() => undefined);
    await jest.advanceTimersByTimeAsync(0);

    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('is asked for a refresh, with nothing read', async () => {
    const { provider, fetch, recall } = auxiliary();

    await ask([listed(certificate('1')), provider], { refresh: true });

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(recall).not.toHaveBeenCalled();
  });

  it('is asked when its answer may no longer be given', async () => {
    const { provider, fetch, stands } = auxiliary();
    stands.mockReturnValue(false);

    const result = await ask([listed(certificate('1')), provider]);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.certificates[0]).toMatchObject({ phone: 'asked' });
  });

  it('reads nothing while its answer is cached', async () => {
    const { provider, recall } = auxiliary(undefined, {
      status: 'found',
      data: requests('cached'),
      fetchedAt: ANSWERED,
      cached: true,
    });

    const result = await ask([listed(certificate('1')), provider]);

    expect(recall).not.toHaveBeenCalled();
    expect(result.certificates[0]).toMatchObject({ phone: 'cached' });
  });

  it('is judged by the certificates of a fallback too', async () => {
    const { provider, fetch } = auxiliary();
    const spare: CompanyDataProvider = {
      ...fake(
        'spare',
        found({ certificates: [certificate('2', '2026-06-18')] }),
      ),
      categories: ['certificates'],
      role: 'fallback',
      standsInFor: 'a',
    };
    const record = jest.fn<(entry: CompanyRecord) => void>();

    const result = await ask([fake('a', failed), provider, spare], {}, record);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.sources.spare).toMatchObject({ origin: 'partial' });
    expect(record).not.toHaveBeenCalled();
  });

  it('records the live certificates with the remembered details', async () => {
    const { provider } = auxiliary();
    const record = jest.fn<(entry: CompanyRecord) => void>();

    await ask([listed(certificate('1')), provider], {}, record);

    expect(record.mock.calls[0]![0]).toMatchObject({
      source: 'a',
      data: { certificates: [{ serial: '1', phone: 'remembered' }] },
    });
  });

  describe('when the call it needs fails', () => {
    const newOne = () =>
      listed(certificate('1'), certificate('2', '2026-06-18'));
    const lost: ProviderResponse = {
      status: 'failed',
      errorClass: 'transient',
      reason: 'timeout',
    };

    it('gives what is remembered, marked stale', async () => {
      const { provider, fetch } = auxiliary();
      fetch.mockResolvedValue(lost);
      const record = jest.fn<(entry: CompanyRecord) => void>();

      const result = await ask([newOne(), provider], {}, record);

      expect(result.certificates.map((c) => c.phone)).toEqual([
        'remembered',
        'remembered',
      ]);
      expect(result.sources.requests).toEqual({
        status: 'found',
        origin: 'stale',
        fetchedAt: ANSWERED,
        errorClass: 'transient',
        error: 'timeout',
      });
      // What only a stale answer tells is not stored as just said.
      expect(record.mock.calls[0]![0].data.certificates![0]).not.toHaveProperty(
        'phone',
      );
    });

    it('refuses it to a caller who takes no stale data', async () => {
      const { provider, fetch } = auxiliary();
      fetch.mockResolvedValue(lost);

      const result = await ask([newOne(), provider], { stale: false });

      expect(result.certificates[0]).not.toHaveProperty('phone');
      expect(result.sources.requests).toEqual({
        status: 'failed',
        errorClass: 'transient',
        error: 'timeout',
      });
    });

    it.each<[string, ProviderResponse]>([
      [
        'our request was rejected',
        { status: 'failed', errorClass: 'our_fault', reason: 'auth' },
      ],
      ['nothing may stand in', { ...lost, noStandIn: true }],
    ])('gives nothing when %s', async (_, response) => {
      const { provider, fetch } = auxiliary();
      fetch.mockResolvedValue(response);

      const result = await ask([newOne(), provider]);

      expect(result.certificates[0]).not.toHaveProperty('phone');
      expect(result.sources.requests).toMatchObject({ status: 'failed' });
    });

    it('gives nothing once the source has taken the answer back', async () => {
      const { provider, fetch, stands } = auxiliary();
      fetch.mockResolvedValue(lost);
      stands.mockReturnValue(false);

      const result = await ask([newOne(), provider]);

      expect(result.sources.requests).toMatchObject({ status: 'failed' });
    });

    it('gives nothing older than allowed', async () => {
      const { provider, fetch } = auxiliary({
        data: requests('old'),
        fetchedAt: '2026-05-01T00:00:00.000Z',
      });
      fetch.mockResolvedValue(lost);

      const result = await ask([newOne(), provider]);

      expect(result.sources.requests).toMatchObject({ status: 'failed' });
    });
  });

  describe('what it waits for', () => {
    const controlled = (
      name: string,
      categories: CompanyDataProvider['categories'],
    ) => {
      let answer!: (response: ProviderResponse) => void;
      const response = new Promise<ProviderResponse>((resolve) => {
        answer = resolve;
      });
      const provider: CompanyDataProvider = {
        ...fake(name, failed),
        categories,
        fetch: () => response,
      };
      return { provider, answer };
    };
    const withNew = found({
      certificates: [certificate('2', '2026-06-18')],
    });

    it('does not wait for a source without certificates', async () => {
      const { provider, fetch } = auxiliary();
      const slow = controlled('licenses', ['licenses']);

      const work = ask([
        listed(certificate('2', '2026-06-18')),
        slow.provider,
        provider,
      ]);
      await jest.advanceTimersByTimeAsync(0);

      expect(fetch).toHaveBeenCalledTimes(1);
      slow.answer(found({ licenses: [] }));
      await work;
    });

    it('waits for a slow source of certificates', async () => {
      const { provider, fetch } = auxiliary();
      const slow = controlled('slow', ['certificates']);

      const work = ask([slow.provider, provider]);
      await jest.advanceTimersByTimeAsync(0);
      expect(fetch).not.toHaveBeenCalled();
      slow.answer(withNew);
      await work;

      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it.each<[string, ProviderResponse]>([
      ['failed', failed],
      ['unknown', unknown],
      ['said not_found', notFound],
      ['left them out', { ...found({}), unavailable: ['certificates'] }],
    ])('is asked when the source of certificates %s', async (_, response) => {
      const { provider, fetch } = auxiliary();
      const other: CompanyDataProvider = {
        ...fake('licenses', found({ licenses: [] })),
        categories: ['licenses'],
      };

      await ask([fake('a', response), other, provider]);

      expect(fetch).toHaveBeenCalledTimes(1);
    });
  });
});

describe('CompaniesService.lookup with a support partner source', () => {
  const NOW = new Date('2026-06-20T12:00:00.000Z');
  const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

  const licenses = (
    reports = '2027-01-01',
    payroll = '2027-01-01',
  ): ProviderResult => ({
    licenses: [
      {
        externalId: '1',
        type: 'LOCAL',
        issuedAt: '2026-01-01',
        modules: [
          { name: 'reports', expiresAt: reports },
          { name: 'payroll', expiresAt: payroll },
        ],
      },
    ],
  });

  /** A licenses source whose answer the test may change. */
  function main(first: ProviderResponse = found(licenses())) {
    const fetch = jest
      .fn<CompanyDataProvider['fetch']>()
      .mockResolvedValue(first);
    return {
      provider: {
        ...fake('a', first),
        categories: ['licenses'] as const,
        fetch,
      },
      says: (response: ProviderResponse) => fetch.mockResolvedValue(response),
    };
  }

  const partnered = (
    supportPartner: string,
    at = NOW.toISOString(),
  ): ProviderResponse => ({
    status: 'found',
    data: { supportPartner },
    fetchedAt: at,
  });

  /** Remembers its last live answer, as the snapshot layer does. */
  function support() {
    let stored: { data: ProviderResult; fetchedAt: string } | undefined;
    let cached: ProviderResponse | undefined;
    const fetch = jest.fn<CompanyDataProvider['fetch']>();
    const answers = (response: ProviderResponse) =>
      fetch.mockImplementation(() => {
        if (response.status === 'found' && !response.stale) stored = response;
        return Promise.resolve(response);
      });
    answers(partnered('First partner'));
    const stands = jest.fn(() => true);
    const recall = jest.fn(() =>
      Promise.resolve(stored && { ...stored, stands }),
    );
    const provider = {
      ...fake('partner', unknown),
      categories: ['supportPartner'] as const,
      role: 'auxiliary' as const,
      fetch,
      peek: jest.fn(() => cached),
      recall,
      deadlineMs: 5000,
    };
    return {
      provider,
      fetch,
      recall,
      stands,
      answers,
      caches: (response?: ProviderResponse) => (cached = response),
      stores: (supportPartner: string, fetchedAt: string) =>
        (stored = { data: { supportPartner }, fetchedAt }),
    };
  }

  const serve = (providers: CompanyDataProvider[], names?: string[]) =>
    new CompaniesService(
      providers,
      new MetricsService(),
      { record: () => {} } as unknown as CompanyRecorder,
      MAX_AGE_MS,
      names,
    );

  /** A service which has asked the partner once. */
  async function asked(names?: string[]) {
    const source = main();
    const partner = support();
    const service = serve([source.provider, partner.provider], names);
    await service.lookup(CODE);
    jest.setSystemTime(NOW.getTime() + 60_000);
    partner.fetch.mockClear();
    partner.answers(partnered('Second partner', new Date().toISOString()));
    return { source, partner, service };
  }

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('gives the partner and says where it came from', async () => {
    const source = main();
    const partner = support();

    const result = await serve([source.provider, partner.provider]).lookup(
      CODE,
    );

    expect(result.supportPartner).toBe('First partner');
    expect(result.sources['partner']).toEqual({
      status: 'found',
      origin: 'live',
      fetchedAt: NOW.toISOString(),
    });
  });

  it('is asked at once when nothing is known, with nothing read', async () => {
    const source = main();
    const partner = support();
    source.provider.fetch.mockReturnValue(
      new Promise<ProviderResponse>(() => undefined),
    );

    void serve([source.provider, partner.provider])
      .lookup(CODE)
      .catch(() => undefined);
    await jest.advanceTimersByTimeAsync(0);

    expect(partner.fetch).toHaveBeenCalledTimes(1);
    expect(partner.recall).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(5000);
  });

  it('is not asked while the reporting module is the same', async () => {
    const { partner, service } = await asked();

    const result = await service.lookup(CODE);

    expect(partner.fetch).not.toHaveBeenCalled();
    expect(result.supportPartner).toBe('First partner');
    expect(result.sources['partner']).toMatchObject({
      status: 'found',
      origin: 'cache',
    });
  });

  it('is not asked when only another module has changed', async () => {
    const { source, partner, service } = await asked();
    source.says(found(licenses('2027-01-01', '2029-01-01')));

    await service.lookup(CODE);

    expect(partner.fetch).not.toHaveBeenCalled();
  });

  it('is asked, past the cache, once the reporting module has changed', async () => {
    const { source, partner, service } = await asked();
    partner.caches(partnered('First partner'));
    source.says(found(licenses('2028-01-01')));

    const result = await service.lookup(CODE);

    expect(partner.fetch).toHaveBeenCalledWith(
      CODE,
      expect.objectContaining({ refresh: true }),
    );
    expect(result.supportPartner).toBe('Second partner');

    partner.caches();
    await service.lookup(CODE);
    expect(partner.fetch).toHaveBeenCalledTimes(1);
  });

  it('goes by the configured module names', async () => {
    const { source, partner, service } = await asked(['payroll']);

    source.says(found(licenses('2028-01-01')));
    await service.lookup(CODE);
    expect(partner.fetch).not.toHaveBeenCalled();

    source.says(found(licenses('2028-01-01', '2028-01-01')));
    await service.lookup(CODE);
    expect(partner.fetch).toHaveBeenCalledTimes(1);
  });

  it.each<[string, ProviderResponse]>([
    ['failed', failed],
    ['cannot tell', unknown],
    [
      'gave stale data',
      {
        ...found(licenses()),
        stale: { errorClass: 'transient', reason: 'network' },
      } as ProviderResponse,
    ],
    [
      'left the licenses out',
      {
        ...found(licenses()),
        unavailable: ['licenses'],
      } as ProviderResponse,
    ],
    ['gave no licenses at all', found({ name: 'Company' })],
    ['gave a module without a date', found(licenses(''))],
  ])('is asked when the licenses source %s', async (_, response) => {
    const { source, partner, service } = await asked();
    source.says(response);

    await service.lookup(CODE).catch(() => undefined);

    expect(partner.fetch).toHaveBeenCalledTimes(1);
  });

  it('is asked for a refresh', async () => {
    const { partner, service } = await asked();

    await service.lookup(CODE, { refresh: true });

    expect(partner.fetch).toHaveBeenCalledWith(
      CODE,
      expect.objectContaining({ refresh: true }),
    );
  });

  it('is asked when its answer is older than allowed', async () => {
    const { partner, service } = await asked();
    jest.setSystemTime(NOW.getTime() + MAX_AGE_MS + 1);

    await service.lookup(CODE);

    expect(partner.fetch).toHaveBeenCalledTimes(1);
  });

  it('is asked when the store holds an older answer than the one seen', async () => {
    const { partner, service } = await asked();
    partner.stores('Old partner', '2026-06-01T00:00:00.000Z');

    await service.lookup(CODE);

    expect(partner.fetch).toHaveBeenCalledTimes(1);
  });

  it('is asked when its answer may no longer be given', async () => {
    const { partner, service } = await asked();
    partner.stands.mockReturnValue(false);

    await service.lookup(CODE);

    expect(partner.fetch).toHaveBeenCalledTimes(1);
  });

  describe('when the call it needs fails', () => {
    async function changed(response: ProviderResponse = failed) {
      const known = await asked();
      known.source.says(found(licenses('2028-01-01')));
      known.partner.answers(response);
      return known;
    }

    it('gives what is remembered, marked stale, and asks again', async () => {
      const { partner, service } = await changed();

      const result = await service.lookup(CODE);

      expect(result.supportPartner).toBe('First partner');
      expect(result.sources['partner']).toMatchObject({
        origin: 'stale',
        errorClass: 'transient',
      });
      await service.lookup(CODE);
      expect(partner.fetch).toHaveBeenCalledTimes(2);
    });

    it('refuses it to a caller who takes no stale data', async () => {
      const { service } = await changed();

      const result = await service.lookup(CODE, { stale: false });

      expect(result.supportPartner).toBeNull();
      expect(result.sources['partner']).toMatchObject({ status: 'failed' });
    });

    it('gives nothing after our own fault', async () => {
      const { service } = await changed({
        status: 'failed',
        errorClass: 'our_fault',
        reason: 'auth',
      });

      const result = await service.lookup(CODE);

      expect(result.supportPartner).toBeNull();
    });
  });

  it('says it does not know after an empty answer, and asks again', async () => {
    const source = main();
    const partner = support();
    partner.answers(unknown);
    const service = serve([source.provider, partner.provider]);

    const result = await service.lookup(CODE);
    await service.lookup(CODE);

    expect(result.supportPartner).toBeNull();
    expect(result.sources['partner']).toEqual({
      status: 'unknown',
      unavailable: ['supportPartner'],
    });
    expect(partner.fetch).toHaveBeenCalledTimes(2);
  });

  describe('when the reporting module has changed', () => {
    async function changed(response: ProviderResponse) {
      const known = await asked();
      known.source.says(found(licenses('2028-01-01')));
      known.partner.answers(response);
      await known.service.lookup(CODE);
      known.partner.fetch.mockClear();
      jest.setSystemTime(NOW.getTime() + 120_000);
      return known;
    }

    it.each<[string, ProviderResponse]>([
      [
        'a stale answer',
        {
          ...partnered('First partner'),
          stale: { errorClass: 'transient', reason: 'timeout' },
        } as ProviderResponse,
      ],
      [
        'an answer cached before',
        { ...partnered('First partner'), cached: true } as ProviderResponse,
      ],
    ])('asks again after %s', async (_, response) => {
      const { partner, service } = await changed(response);

      await service.lookup(CODE);

      expect(partner.fetch).toHaveBeenCalledWith(
        CODE,
        expect.objectContaining({ refresh: true }),
      );
    });

    // The call which outlived the deadline has filled them both.
    it.each(['cache', 'store'] as const)(
      'takes from the %s the answer given since',
      async (from) => {
        const { partner, service } = await changed(failed);
        const at = new Date(NOW.getTime() + 90_000).toISOString();
        if (from === 'cache') partner.caches(partnered('Late partner', at));
        else partner.stores('Late partner', at);

        const result = await service.lookup(CODE);

        expect(partner.fetch).not.toHaveBeenCalled();
        expect(result.supportPartner).toBe('Late partner');
        partner.caches();
        partner.stores('Late partner', at);
        await service.lookup(CODE);
        expect(partner.fetch).not.toHaveBeenCalled();
      },
    );
  });

  it.each(['cache', 'store'] as const)(
    'takes from the %s the answer of a first call which gave none in time',
    async (from) => {
      const source = main();
      const partner = support();
      partner.answers(failed);
      const service = serve([source.provider, partner.provider]);
      await service.lookup(CODE);
      partner.fetch.mockClear();
      const at = new Date(NOW.getTime() + 30_000).toISOString();
      if (from === 'cache') partner.caches(partnered('Late partner', at));
      else partner.stores('Late partner', at);
      jest.setSystemTime(NOW.getTime() + 60_000);

      const result = await service.lookup(CODE);
      partner.caches();
      partner.stores('Late partner', at);
      await service.lookup(CODE);

      expect(result.supportPartner).toBe('Late partner');
      expect(partner.fetch).not.toHaveBeenCalled();
    },
  );

  it('leaves time of the deadline to ask when the licenses hang', async () => {
    const { source, partner, service } = await asked();
    source.provider.fetch.mockReturnValue(
      new Promise<ProviderResponse>(() => undefined),
    );

    const result = service.lookup(CODE).catch(() => undefined);
    await jest.advanceTimersByTimeAsync(2999);
    expect(partner.fetch).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);

    expect(partner.fetch).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(2000);
    await result;
  });

  it('is taken only from a source which declares it', async () => {
    const other = fake(
      'b',
      found({ name: 'Company', supportPartner: 'Not asked for' }),
    );

    const result = await serve([other]).lookup(CODE);

    expect(result.supportPartner).toBeNull();
  });

  it('proves nothing about the company', async () => {
    const partner = support();

    await expect(
      serve([main(notFound).provider, partner.provider]).lookup(CODE),
    ).rejects.toThrow(NotFoundException);
  });
});
