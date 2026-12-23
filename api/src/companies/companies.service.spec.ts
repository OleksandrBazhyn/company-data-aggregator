import { jest } from '@jest/globals';
import { BadGatewayException, NotFoundException } from '@nestjs/common';
import { MetricsService } from '../metrics/metrics.service.js';
import { MockProvider } from '../providers/mock.provider.js';
import type {
  CompanyDataProvider,
  ProviderResponse,
  ProviderResult,
} from '../providers/provider.interface.js';
import { CompaniesService } from './companies.service.js';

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

const lookup = (...providers: CompanyDataProvider[]) =>
  new CompaniesService(providers, new MetricsService()).lookup(CODE);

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

      await new CompaniesService(
        [{ ...fake('a', unknown), fetch }],
        new MetricsService(),
      ).lookup(CODE, {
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
        new CompaniesService(providers, new MetricsService()).lookup(CODE, {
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
