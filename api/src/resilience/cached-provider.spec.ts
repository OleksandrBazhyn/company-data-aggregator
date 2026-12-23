import { jest } from '@jest/globals';
import type {
  CompanyDataProvider,
  ProviderResponse,
} from '../providers/provider.interface.js';
import { type CacheEntry, CachedProvider } from './cached-provider.js';
import { MemoryStore } from './memory-store.js';

const CODE = '12345678';
const FRESH_SEC = 600;
const START = Date.UTC(2026, 0, 1);

const found = (name: string, fetchedAt = '2026-01-01T00:00:00.000Z') =>
  ({
    status: 'found',
    fetchedAt,
    data: { name, vat: { isPayer: false } },
  }) satisfies ProviderResponse;
const notFound: ProviderResponse = {
  status: 'not_found',
  fetchedAt: '2026-01-01T00:00:00.000Z',
};

const notCacheable: [string, ProviderResponse][] = [
  ...(['transient', 'blocked', 'bad_content', 'our_fault'] as const).map(
    (errorClass): [string, ProviderResponse] => [
      `a ${errorClass} failure`,
      { status: 'failed', errorClass, reason: 'http' },
    ],
  ),
  ['unknown', { status: 'unknown', fetchedAt: '2026-01-01T00:00:00.000Z' }],
  ['a partial answer', { ...found('partial'), unavailable: ['licenses'] }],
  [
    'a stale answer',
    { ...found('old'), stale: { errorClass: 'transient', reason: 'timeout' } },
  ],
];

/** What the cache gives back for an answer it has kept. */
const fromCache = (response: ProviderResponse) => ({
  ...response,
  cached: true,
});

function setup({ freshSec = FRESH_SEC } = {}) {
  let time = START;
  const store = new MemoryStore<CacheEntry>({ now: () => new Date(time) });
  const fetch = jest.fn<CompanyDataProvider['fetch']>();
  const source: CompanyDataProvider = {
    name: 'demo',
    categories: ['name', 'vat'],
    ttl: { freshSec, staleSec: 3600 },
    role: 'fallback',
    timeoutMs: 30_000,
    fetch,
  };
  return {
    store,
    source,
    fetch,
    cached: new CachedProvider(source, store),
    advance: (ms: number) => {
      time += ms;
    },
  };
}

describe('CachedProvider', () => {
  it('keeps the description of the wrapped provider', () => {
    const { cached, source } = setup();

    expect(cached).toMatchObject({
      name: source.name,
      categories: source.categories,
      ttl: source.ttl,
      role: source.role,
      timeoutMs: source.timeoutMs,
    });
  });

  it.each([
    ['found', found('first')],
    ['not_found', notFound],
  ])('answers %s from the cache while it is fresh', async (_, response) => {
    const { cached, fetch, advance } = setup();
    fetch.mockResolvedValueOnce(response).mockResolvedValue(found('second'));

    await cached.fetch(CODE);
    advance(FRESH_SEC * 1000 - 1);
    // Equality covers `fetchedAt`: it stays the time the source answered.
    await expect(cached.fetch(CODE)).resolves.toEqual(fromCache(response));
    expect(fetch).toHaveBeenCalledTimes(1);

    advance(1);
    await expect(cached.fetch(CODE)).resolves.toEqual(found('second'));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each(notCacheable)('does not cache %s', async (_, response) => {
    const { cached, fetch } = setup();
    fetch.mockResolvedValueOnce(response).mockResolvedValue(found('second'));

    await expect(cached.fetch(CODE)).resolves.toEqual(response);
    await expect(cached.fetch(CODE)).resolves.toEqual(found('second'));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('caches nothing when the source rejects', async () => {
    const { cached, fetch } = setup();
    fetch
      .mockRejectedValueOnce(new Error('bug'))
      .mockResolvedValue(found('second'));

    await expect(cached.fetch(CODE)).rejects.toThrow('bug');
    await expect(cached.fetch(CODE)).resolves.toEqual(found('second'));
  });

  it('asks the source every time when freshSec is 0', async () => {
    const { cached, fetch } = setup({ freshSec: 0 });
    fetch.mockResolvedValue(found('first'));

    await cached.fetch(CODE);
    await cached.fetch(CODE);

    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps codes and providers apart in a shared store', async () => {
    const { cached, fetch, source, store } = setup();
    const other = new CachedProvider({ ...source, name: 'other' }, store);
    fetch.mockResolvedValue(found('first'));

    await cached.fetch(CODE);
    await cached.fetch('1234567890');
    await other.fetch(CODE);

    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('passes the options to the source', async () => {
    const { cached, fetch } = setup();
    fetch.mockResolvedValue(found('first'));
    const { signal } = new AbortController();

    await cached.fetch(CODE, { signal });

    expect(fetch).toHaveBeenCalledWith(CODE, { signal });
  });

  it('caches an answer with nothing unavailable', async () => {
    const { cached, fetch } = setup();
    const complete = { ...found('first'), unavailable: [] };
    fetch.mockResolvedValue(complete);

    await cached.fetch(CODE);
    await expect(cached.fetch(CODE)).resolves.toEqual(fromCache(complete));

    expect(fetch).toHaveBeenCalledTimes(1);
  });

  describe('when calls finish out of order', () => {
    /** Starts a call that answers only when the test says so. */
    function start(
      { cached, fetch }: ReturnType<typeof setup>,
      refresh = false,
    ) {
      let answer!: (response: ProviderResponse) => void;
      fetch.mockImplementationOnce(
        () => new Promise((resolve) => (answer = resolve)),
      );
      const done = cached.fetch(CODE, { refresh });
      return async (response: ProviderResponse) => {
        answer(response);
        await done;
      };
    }

    it('keeps the answer of the call that started later', async () => {
      const context = setup();
      const older = start(context);
      const newer = start(context, true);

      await newer(found('newer'));
      // The later `fetchedAt` of the slow call must not make it win.
      await older(found('older', '2026-01-01T00:05:00.000Z'));

      await expect(context.cached.fetch(CODE)).resolves.toEqual(
        fromCache(found('newer')),
      );
      expect(context.fetch).toHaveBeenCalledTimes(2);
    });

    it('takes both answers of calls that finish in order', async () => {
      const context = setup();
      const older = start(context);
      const newer = start(context, true);

      await older(found('older'));
      await newer(found('newer'));

      await expect(context.cached.fetch(CODE)).resolves.toEqual(
        fromCache(found('newer')),
      );
    });

    it('updates the entry again once it has expired', async () => {
      const context = setup();
      const older = start(context);
      const newer = start(context, true);
      await newer(found('newer'));
      await older(found('older'));

      context.advance(FRESH_SEC * 1000);
      context.fetch.mockResolvedValue(found('next'));
      await context.cached.fetch(CODE);

      await expect(context.cached.fetch(CODE)).resolves.toEqual(
        fromCache(found('next')),
      );
      expect(context.fetch).toHaveBeenCalledTimes(3);
    });
  });

  describe('refresh', () => {
    it.each([
      ['found', found('second', '2026-01-01T00:01:00.000Z')],
      ['not_found', notFound],
    ])('asks the source and stores %s', async (_, response) => {
      const { cached, fetch } = setup();
      fetch.mockResolvedValueOnce(found('first')).mockResolvedValue(response);

      await cached.fetch(CODE);
      await expect(cached.fetch(CODE, { refresh: true })).resolves.toEqual(
        response,
      );
      await expect(cached.fetch(CODE)).resolves.toEqual(fromCache(response));
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    it.each(notCacheable)(
      'keeps the fresh entry after %s',
      async (_, response) => {
        const { cached, fetch, advance } = setup();
        fetch.mockResolvedValueOnce(found('first')).mockResolvedValue(response);

        await cached.fetch(CODE);
        advance(1000);
        await expect(cached.fetch(CODE, { refresh: true })).resolves.toEqual(
          response,
        );
        await expect(cached.fetch(CODE)).resolves.toEqual(
          fromCache(found('first')),
        );
        expect(fetch).toHaveBeenCalledTimes(2);
      },
    );
  });

  it('is not changed by what a consumer does to an answer', async () => {
    const { cached, fetch } = setup();
    fetch.mockResolvedValue(found('first'));
    const spoil = (response: ProviderResponse) => {
      if (response.status !== 'found') throw new Error('expected data');
      response.data.name = 'spoiled';
      response.data.vat!.isPayer = true;
    };

    spoil(await cached.fetch(CODE));
    spoil(await cached.fetch(CODE));

    await expect(cached.fetch(CODE)).resolves.toEqual(
      fromCache(found('first')),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
