import { jest } from '@jest/globals';
import { BadGatewayException, NotFoundException } from '@nestjs/common';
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
const failed: ProviderResponse = { status: 'failed', reason: 'network' };

const fake = (
  name: string,
  response: ProviderResponse,
): CompanyDataProvider => ({
  name,
  categories: ['name', 'licenses', 'certificates', 'vat'],
  ttl: { freshSec: 1, staleSec: 1 },
  fetch: () => Promise.resolve(response),
});

const broken: CompanyDataProvider = {
  ...fake('broken', failed),
  fetch: () => Promise.reject(new Error('bug in the provider')),
};

const lookup = (...providers: CompanyDataProvider[]) =>
  new CompaniesService(providers).lookup(CODE);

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
          hanging: { status: 'failed', error: 'timeout' },
        },
      });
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
        a: { status: 'found' },
        b: { status: 'failed', error: 'network' },
        c: { status: 'not_found' },
      });
    });

    it('survives a source that rejects', async () => {
      const result = await lookup(fake('a', found({ name })), broken);

      expect(result.name).toBe(name);
      expect(result.sources['broken']?.status).toBe('failed');
    });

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
        unavailable: ['vat'],
      });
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
