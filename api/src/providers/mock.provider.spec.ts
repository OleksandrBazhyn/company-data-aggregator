import { jest } from '@jest/globals';
import { dedupeLicenses } from '../domain/dedupe.js';
import { enrichCertificates } from '../domain/enrich.js';
import { certificateStatus } from '../domain/status.js';
import {
  MockFallbackProvider,
  MockPartnerProvider,
  MockProvider,
  MockRequestsProvider,
  type MockFault,
} from './mock.provider.js';
import type {
  CompanyDataProvider,
  ProviderResponse,
} from './provider.interface.js';

const NOW = new Date('2026-11-27T12:00:00Z');
const mock = (now = NOW) => new MockProvider({ now: () => now, delayMs: 0 });

async function found(code: string, provider = mock()) {
  const response = await provider.fetch(code);
  if (response.status !== 'found') throw new Error(response.status);
  return response;
}

describe('MockProvider', () => {
  it('reports an unknown company as not_found', async () => {
    const response = await mock().fetch('00000000');

    expect(response).toEqual({
      status: 'not_found',
      fetchedAt: NOW.toISOString(),
    });
  });

  it('is a primary source with the default timeout', () => {
    const provider: CompanyDataProvider = mock();

    expect(provider.role).toBe('primary');
    expect(provider.timeoutMs).toBeUndefined();
  });

  it('simulates a broken source as failed', async () => {
    const response = await mock().fetch('99999999');

    expect(response).toEqual({
      status: 'failed',
      errorClass: 'transient',
      reason: 'network',
    });
  });

  it('returns the same data for the same code', async () => {
    expect(await found('12345678')).toEqual(await found('12345678'));
  });

  it('returns different companies for different codes', async () => {
    const first = await found('12345678');
    const second = await found('87654321');

    expect(first.data.name).not.toBe(second.data.name);
    expect(first.data.certificates?.[0]?.serial).not.toBe(
      second.data.certificates?.[0]?.serial,
    );
  });

  it('fills every category it declares', async () => {
    const provider = mock();
    const { data } = await found('12345678', provider);

    expect(Object.keys(data).sort()).toEqual([...provider.categories].sort());
  });

  it.each(['12345678', '87654321', '1234567890'])(
    'has every certificate status for %s',
    async (code) => {
      const { data } = await found(code);

      const statuses = data.certificates?.map((c) => certificateStatus(c, NOW));
      expect(new Set(statuses)).toEqual(
        new Set(['active', 'expiring', 'expired', 'revoked']),
      );
    },
  );

  it('has a duplicated license module to dedupe', async () => {
    const { data } = await found('12345678');
    const modules = data.licenses!.flatMap((license) => license.modules);

    expect(dedupeLicenses(modules).length).toBeLessThan(modules.length);
  });

  it('keeps dates relative to now, so the demo does not go stale', async () => {
    const later = new Date('2030-06-15T12:00:00Z');
    const { data } = await found('12345678', mock(later));

    const statuses = data.certificates?.map((c) => certificateStatus(c, later));
    expect(statuses).toContain('active');
    expect(statuses).toContain('expiring');
  });

  it('leaves a part of the contacts to the auxiliary source', async () => {
    const { data } = await found('12345678');

    for (const certificate of data.certificates!) {
      expect(certificate.email).toMatch(/@example\.com$/);
      expect(certificate).not.toHaveProperty('phone');
      expect(certificate).not.toHaveProperty('address');
      expect(certificate).not.toHaveProperty('city');
    }
  });

  it('fails with a timeout when the call is aborted', async () => {
    const provider = new MockProvider({ delayMs: 10_000 });

    const response = await provider.fetch('12345678', {
      signal: AbortSignal.timeout(5),
    });

    expect(response).toEqual({
      status: 'failed',
      errorClass: 'transient',
      reason: 'timeout',
    });
  });

  describe('with a fault switched on', () => {
    const CODES = ['12345678', '00000000', '99999999'];

    it.each([
      ['server_error', 'transient', 'http', 503],
      ['forbidden', 'blocked', 'auth', 403],
      ['empty', 'bad_content', 'parse', 200],
      ['expired_session', 'bad_content', 'auth', 200],
    ] as const)(
      'fails every code with %s',
      async (fault, errorClass, reason, httpStatus) => {
        const provider = new MockProvider({ fault, delayMs: 0 });

        for (const code of CODES) {
          expect(await provider.fetch(code)).toEqual({
            status: 'failed',
            errorClass,
            reason,
            httpStatus,
          });
        }
      },
    );

    describe('on a fake clock', () => {
      beforeEach(() => {
        jest.useFakeTimers();
      });
      afterEach(() => {
        jest.useRealTimers();
      });

      it('fails no sooner than it would have answered', async () => {
        let response: ProviderResponse | undefined;
        void new MockProvider({ fault: 'server_error' })
          .fetch('12345678')
          .then((r) => {
            response = r;
          });

        await jest.advanceTimersByTimeAsync(199);
        expect(response).toBeUndefined();

        await jest.advanceTimersByTimeAsync(301);
        expect(response).toMatchObject({ status: 'failed' });
      });

      it.each([
        ['12345678', 'found'],
        ['00000000', 'not_found'],
        ['99999999', 'failed'],
      ])(
        'answers %s as usual, but after 30 s, when slow',
        async (code, status) => {
          let response: ProviderResponse | undefined;
          void new MockProvider({ fault: 'slow', delayMs: 0 })
            .fetch(code)
            .then((r) => {
              response = r;
            });

          await jest.advanceTimersByTimeAsync(29_999);
          expect(response).toBeUndefined();

          await jest.advanceTimersByTimeAsync(1);
          expect(response).toMatchObject({ status });
        },
      );

      it('stops waiting when a slow call is aborted', async () => {
        const controller = new AbortController();
        const response = new MockProvider({ fault: 'slow' }).fetch('12345678', {
          signal: controller.signal,
        });

        controller.abort();

        await expect(response).resolves.toEqual({
          status: 'failed',
          errorClass: 'transient',
          reason: 'timeout',
        });
        expect(jest.getTimerCount()).toBe(0);
      });
    });
  });
});

describe('MockPartnerProvider', () => {
  const partner = (fault?: MockFault) =>
    new MockPartnerProvider({ now: () => NOW, delayMs: 0, fault });

  it('is an auxiliary source of the support partner only', async () => {
    expect(partner()).toMatchObject({
      name: 'mock-partner',
      role: 'auxiliary',
      categories: ['supportPartner'],
    });
    await expect(partner().fetch('12345678')).resolves.toEqual({
      status: 'found',
      fetchedAt: NOW.toISOString(),
      data: { supportPartner: 'Demo-support' },
    });
  });

  it('can be broken on its own', async () => {
    await expect(partner('forbidden').fetch('12345678')).resolves.toMatchObject(
      { status: 'failed', errorClass: 'blocked' },
    );
  });
});

describe('MockRequestsProvider', () => {
  const requests = (now = NOW) =>
    new MockRequestsProvider({ now: () => now, delayMs: 0 });

  it('is an auxiliary source of certificate requests only', async () => {
    const provider = requests();
    const response = await provider.fetch('12345678');

    expect(provider).toMatchObject({ name: 'mock-requests' });
    expect(provider.role).toBe('auxiliary');
    expect(response).toMatchObject({ status: 'found' });
    expect(response.status === 'found' && Object.keys(response.data)).toEqual(
      provider.categories,
    );
  });

  // The main answer may be a day old, from the cache or a snapshot.
  it.each([NOW, new Date(NOW.getTime() + 86_400_000)])(
    'completes every certificate of the main mock with fictitious contacts (%s)',
    async (later) => {
      const { data } = await found('12345678');
      const response = await requests(later).fetch('12345678');
      if (response.status !== 'found') throw new Error(response.status);

      const enriched = enrichCertificates(
        data.certificates!,
        response.data.certificateRequests!,
      );

      for (const certificate of enriched) {
        expect(certificate.phone).toMatch(/^\+38000/);
        expect(certificate.address).toBeTruthy();
        expect(certificate.city).toBeTruthy();
      }
    },
  );

  it.each([
    ['00000000', 'not_found'],
    ['99999999', 'failed'],
  ])('answers %s like the main mock', async (code, status) => {
    const response = await requests().fetch(code);

    expect(response.status).toBe(status);
    expect(response).toEqual(await mock().fetch(code));
  });

  it('can be broken on its own', async () => {
    const provider = new MockRequestsProvider({
      fault: 'forbidden',
      delayMs: 0,
    });

    await expect(provider.fetch('12345678')).resolves.toMatchObject({
      errorClass: 'blocked',
    });
  });

  describe('session', () => {
    const signIn = () => jest.spyOn(MockRequestsProvider.prototype, 'signIn');
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('signs in once for parallel requests', async () => {
      const login = signIn();
      const provider = requests();

      await Promise.all([
        provider.fetch('12345678'),
        provider.fetch('87654321'),
      ]);
      await provider.fetch('12345678');

      expect(login).toHaveBeenCalledTimes(1);
    });

    it('takes a refused session as expired and pauses the logins', async () => {
      const login = signIn();
      const provider = new MockRequestsProvider({
        fault: 'expired_session',
        delayMs: 0,
      });
      const expired = {
        status: 'failed',
        errorClass: 'bad_content',
        reason: 'auth',
      };

      await expect(provider.fetch('12345678')).resolves.toEqual(expired);
      await expect(provider.fetch('12345678')).resolves.toEqual(expired);

      expect(login).toHaveBeenCalledTimes(1);
    });
  });
});

describe('MockFallbackProvider', () => {
  const fallback = () =>
    new MockFallbackProvider({ now: () => NOW, delayMs: 0 });

  it('stands in for the certificates of the main mock', () => {
    const provider: CompanyDataProvider = fallback();

    expect(provider).toMatchObject({
      name: 'mock-fallback',
      role: 'fallback',
      standsInFor: 'mock',
      categories: ['certificates'],
    });
  });

  it('lists the same certificates without saying which are revoked', async () => {
    const main = await found('12345678');
    const response = await fallback().fetch('12345678');

    if (response.status !== 'found') throw new Error(response.status);
    const list = response.data.certificates!;
    expect(list.map((c) => c.serial)).toEqual(
      main.data.certificates!.map((c) => c.serial),
    );
    for (const certificate of list) {
      expect(certificate).toMatchObject({
        status: 'UNKNOWN',
        crypt: 'UNKNOWN',
      });
      expect(certificate).not.toHaveProperty('storageType');
    }
  });
});
