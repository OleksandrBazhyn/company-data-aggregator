import { jest } from '@jest/globals';
import {
  type CompanyDataProvider,
  DEFAULT_PROVIDER_TIMEOUT_MS,
  type ProviderResponse,
} from '../providers/provider.interface.js';
import { type CacheEntry, CachedProvider } from './cached-provider.js';
import { MemoryStore } from './memory-store.js';
import { SingleFlightProvider } from './single-flight-provider.js';

const CODE = '12345678';
const fetchedAt = '2026-01-01T00:00:00.000Z';

const found = (name: string) =>
  ({ status: 'found', fetchedAt, data: { name } }) satisfies ProviderResponse;
const failed: ProviderResponse = {
  status: 'failed',
  errorClass: 'transient',
  reason: 'network',
};
const timedOut: ProviderResponse = {
  status: 'failed',
  errorClass: 'transient',
  reason: 'timeout',
};

/** What the cache gives back for an answer it has kept. */
const fromCache = (response: ProviderResponse) => ({
  ...response,
  cached: true,
});

/** The stack of the application, over a source that answers when told to. */
function setup({ timeoutMs }: { timeoutMs?: number } = {}) {
  const calls: {
    signal: AbortSignal | undefined;
    answer: (response: ProviderResponse) => void;
    fail: (error: Error) => void;
  }[] = [];
  // Ignores the signal on purpose: the deadline must not depend on the source.
  const fetch = jest.fn<CompanyDataProvider['fetch']>(
    (_code, options) =>
      new Promise((answer, fail) => {
        calls.push({ signal: options?.signal, answer, fail });
      }),
  );
  const source: CompanyDataProvider = {
    name: 'demo',
    categories: ['name'],
    ttl: { freshSec: 600, staleSec: 3600 },
    role: 'fallback',
    timeoutMs,
    fetch,
  };
  const store = new MemoryStore<CacheEntry>();
  const set = jest.spyOn(store, 'set');
  const provider = new SingleFlightProvider(new CachedProvider(source, store));
  return { source, provider, fetch, calls, set };
}

/** Lets the promise chains run without moving the clock. */
const settle = () => jest.advanceTimersByTimeAsync(0);

/** What a promise has resolved to so far. */
function watch(promise: Promise<ProviderResponse>) {
  const state: { response?: ProviderResponse } = {};
  void promise.then((response) => {
    state.response = response;
  });
  return state;
}

describe('SingleFlightProvider', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('keeps the description of the wrapped provider', () => {
    const { provider, source } = setup({ timeoutMs: 30_000 });

    expect(provider).toMatchObject({
      name: source.name,
      categories: source.categories,
      ttl: source.ttl,
      role: source.role,
      timeoutMs: source.timeoutMs,
    });
  });

  it('makes one call and one cache write for 10 parallel requests', async () => {
    const { provider, fetch, calls, set } = setup();

    const requests = Array.from({ length: 10 }, () => provider.fetch(CODE));
    calls[0]!.answer(found('first'));

    await expect(Promise.all(requests)).resolves.toEqual(
      Array.from({ length: 10 }, () => found('first')),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('keeps different codes apart', () => {
    const { provider, fetch } = setup();

    void provider.fetch(CODE);
    void provider.fetch('1234567890');

    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('gives every client its own copy', async () => {
    const { provider, calls } = setup();
    const first = provider.fetch(CODE);
    const second = provider.fetch(CODE);
    calls[0]!.answer(found('first'));

    const spoiled = await first;
    if (spoiled.status !== 'found') throw new Error('expected data');
    spoiled.data.name = 'spoiled';

    await expect(second).resolves.toEqual(found('first'));
  });

  describe('when a client gives up', () => {
    it('lets only that client go', async () => {
      const { provider, fetch, calls } = setup();
      const client = new AbortController();
      const leaving = watch(provider.fetch(CODE, { signal: client.signal }));
      const staying = watch(provider.fetch(CODE));

      client.abort();
      await settle();

      expect(leaving.response).toEqual(timedOut);
      expect(staying.response).toBeUndefined();
      expect(calls[0]!.signal?.aborted).toBe(false);

      calls[0]!.answer(found('first'));
      await settle();

      expect(staying.response).toEqual(found('first'));
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('finishes the call and caches it when nobody is left', async () => {
      const { provider, fetch, calls } = setup();
      const client = new AbortController();
      const leaving = provider.fetch(CODE, { signal: client.signal });
      client.abort();
      await leaving;

      calls[0]!.answer(found('first'));
      await settle();

      await expect(provider.fetch(CODE)).resolves.toEqual(
        fromCache(found('first')),
      );
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('does not wait for a client that had given up before asking', async () => {
      const { provider } = setup();

      await expect(
        provider.fetch(CODE, { signal: AbortSignal.abort() }),
      ).resolves.toEqual(timedOut);
    });
  });

  it.each([
    ['the default timeout', undefined, DEFAULT_PROVIDER_TIMEOUT_MS],
    ['the timeout of the provider', 30_000, 30_000],
  ])('abandons a hung call after %s', async (_, timeoutMs, expected) => {
    const { provider, fetch, calls } = setup({ timeoutMs });
    const first = watch(provider.fetch(CODE));
    const second = watch(provider.fetch(CODE));

    await jest.advanceTimersByTimeAsync(expected - 1);
    expect(first.response).toBeUndefined();
    expect(calls[0]!.signal?.aborted).toBe(false);

    await jest.advanceTimersByTimeAsync(1);
    expect(first.response).toEqual(timedOut);
    expect(second.response).toEqual(timedOut);
    expect(calls[0]!.signal?.aborted).toBe(true);

    void provider.fetch(CODE);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('gives a failure to everyone waiting, but does not remember it', async () => {
    const { provider, fetch, calls } = setup();
    const requests = [provider.fetch(CODE), provider.fetch(CODE)];
    calls[0]!.answer(failed);

    await expect(Promise.all(requests)).resolves.toEqual([failed, failed]);

    void provider.fetch(CODE);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('gives a rejection to everyone waiting, but does not remember it', async () => {
    const { provider, fetch, calls } = setup();
    const requests = Promise.allSettled([
      provider.fetch(CODE),
      provider.fetch(CODE, { signal: new AbortController().signal }),
    ]);
    calls[0]!.fail(new Error('bug'));

    const rejected = { status: 'rejected', reason: new Error('bug') };
    await expect(requests).resolves.toEqual([rejected, rejected]);

    void provider.fetch(CODE);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  // Jest fails the test on an unhandled rejection.
  it('swallows a rejection that nobody waits for any more', async () => {
    const { provider, fetch, calls } = setup();
    const client = new AbortController();
    const leaving = provider.fetch(CODE, { signal: client.signal });
    client.abort();
    await leaving;

    calls[0]!.fail(new Error('bug'));
    await settle();

    void provider.fetch(CODE);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  describe('refresh', () => {
    it('does not join a call that started before it', async () => {
      const { provider, fetch, calls } = setup();
      const older = provider.fetch(CODE);
      const newer = provider.fetch(CODE, { refresh: true });

      expect(fetch).toHaveBeenCalledTimes(2);
      calls[1]!.answer(found('newer'));
      await expect(newer).resolves.toEqual(found('newer'));
      calls[0]!.answer(found('older'));
      await expect(older).resolves.toEqual(found('older'));

      await expect(provider.fetch(CODE)).resolves.toEqual(
        fromCache(found('newer')),
      );
    });

    it('is shared by parallel refreshes and later plain requests', async () => {
      const { provider, fetch, calls } = setup();
      const requests = [
        provider.fetch(CODE, { refresh: true }),
        provider.fetch(CODE, { refresh: true }),
        provider.fetch(CODE),
      ];
      calls[0]!.answer(found('first'));

      await expect(Promise.all(requests)).resolves.toEqual(
        Array.from({ length: 3 }, () => found('first')),
      );
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('stays the call to join when an older one finishes first', async () => {
      const { provider, fetch, calls } = setup();
      const older = provider.fetch(CODE);
      void provider.fetch(CODE, { refresh: true });
      calls[0]!.answer(failed);
      await older;

      void provider.fetch(CODE, { refresh: true });
      void provider.fetch(CODE);

      expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('does not hold back a request the cache can answer', async () => {
      const { provider, calls } = setup();
      const first = provider.fetch(CODE);
      calls[0]!.answer(found('first'));
      await first;
      void provider.fetch(CODE, { refresh: true });

      await expect(provider.fetch(CODE)).resolves.toEqual(
        fromCache(found('first')),
      );
    });
  });
});
