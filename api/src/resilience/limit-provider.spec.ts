import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { httpFailure } from '../providers/http-failure.js';
import {
  type CompanyDataProvider,
  DEFAULT_PROVIDER_TIMEOUT_MS,
  type ProviderResponse,
} from '../providers/provider.interface.js';
import {
  DEFAULT_PROVIDER_CONCURRENCY,
  LimitProvider,
  MAX_QUEUED_CALLS,
} from './limit-provider.js';
import { RETRY_BASE_DELAY_MS, RetryProvider } from './retry-provider.js';

const found: ProviderResponse = {
  status: 'found',
  fetchedAt: '2026-01-01T00:00:00.000Z',
  data: { name: 'live' },
};
const timedOut: ProviderResponse = {
  status: 'failed',
  errorClass: 'transient',
  reason: 'timeout',
};

/** Lets every pending promise continue. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A source whose calls stay open until the test ends them. */
function setup({
  concurrency,
  timeoutMs,
}: { concurrency?: number; timeoutMs?: number } = {}) {
  const open: {
    code: string;
    resolve: (response: ProviderResponse) => void;
    reject: (error: Error) => void;
  }[] = [];
  const fetch = jest.fn<CompanyDataProvider['fetch']>(
    (code) =>
      new Promise((resolve, reject) => open.push({ code, resolve, reject })),
  );
  const source: CompanyDataProvider = {
    name: 'demo',
    categories: ['name'],
    ttl: { freshSec: 600, staleSec: 3600 },
    role: 'primary',
    timeoutMs,
    concurrency,
    fetch,
  };
  const asked = () => fetch.mock.calls.map(([code]) => code);
  return { source, fetch, open, asked, provider: new LimitProvider(source) };
}

/** What a promise has resolved to so far. */
function watch(promise: Promise<ProviderResponse>) {
  const state: { response?: ProviderResponse } = {};
  void promise.then((response) => {
    state.response = response;
  });
  return state;
}

describe('LimitProvider', () => {
  let warned: jest.Spied<Logger['warn']>;

  beforeEach(() => {
    // No queue timer outlives its test; `settle` needs the real `setImmediate`.
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'queueMicrotask'] });
    warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('describes itself as the source it limits', () => {
    const { provider, source } = setup({ timeoutMs: 30_000 });

    expect(provider).toMatchObject({
      name: source.name,
      categories: source.categories,
      ttl: source.ttl,
      role: source.role,
      timeoutMs: 30_000,
    });
  });

  it('passes the code, the options and the answer through', async () => {
    const { provider, fetch, open } = setup();
    const options = { refresh: true, signal: new AbortController().signal };

    const answer = provider.fetch('1', options);
    open[0]!.resolve(found);

    await expect(answer).resolves.toEqual(found);
    expect(fetch).toHaveBeenCalledWith('1', options);
  });

  it.each([
    ['the default', undefined, DEFAULT_PROVIDER_CONCURRENCY],
    ['the limit of the source', 1, 1],
  ])('runs no more calls at once than %s', async (_, concurrency, limit) => {
    const { provider, fetch } = setup({ concurrency });

    for (let i = 0; i <= limit; i += 1) void provider.fetch(String(i));
    await settle();

    expect(fetch).toHaveBeenCalledTimes(limit);
  });

  it('lets the waiting calls in one by one, the oldest first', async () => {
    const { provider, open, asked } = setup({ concurrency: 1 });
    const answers = ['1', '2', '3'].map((code) => provider.fetch(code));

    open[0]!.resolve(found);
    await settle();
    expect(asked()).toEqual(['1', '2']);

    open[1]!.resolve(found);
    await settle();
    expect(asked()).toEqual(['1', '2', '3']);

    open[2]!.resolve(found);
    await expect(Promise.all(answers)).resolves.toEqual([found, found, found]);
  });

  it('does not let a new call overtake the queue', async () => {
    const { provider, open, asked } = setup({ concurrency: 1 });
    void provider.fetch('1');
    void provider.fetch('2');

    open[0]!.resolve(found);
    // Arrives while the freed slot is being handed over.
    queueMicrotask(() => void provider.fetch('3'));
    await settle();

    expect(asked()).toEqual(['1', '2']);
  });

  it('frees the slot when the source rejects', async () => {
    const { provider, open, asked } = setup({ concurrency: 1 });
    const first = provider.fetch('1');
    void provider.fetch('2');

    open[0]!.reject(new Error('bug'));

    await expect(first).rejects.toThrow('bug');
    await settle();
    expect(asked()).toEqual(['1', '2']);
  });

  it('is empty again after all calls have ended', async () => {
    const { provider, open, fetch } = setup({ concurrency: 2 });
    const answers = ['1', '2', '3'].map((code) => provider.fetch(code));
    for (let i = 0; i < 3; i += 1) {
      open[i]!.resolve(found);
      await settle();
    }
    await Promise.all(answers);

    for (const code of ['4', '5', '6']) void provider.fetch(code);
    await settle();

    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it('drops a waiting call at once when its signal aborts', async () => {
    const { provider, open, asked } = setup({ concurrency: 1 });
    const caller = new AbortController();
    void provider.fetch('1');
    const left = watch(provider.fetch('2', { signal: caller.signal }));
    void provider.fetch('3');

    caller.abort();
    await settle();
    expect(left.response).toEqual(timedOut);
    expect(warned.mock.calls).toEqual([
      ['A call to "demo" gave up in the queue, the source was not asked'],
    ]);

    open[0]!.resolve(found);
    await settle();
    expect(asked()).toEqual(['1', '3']);
  });

  it.each([
    ['the default timeout', undefined, DEFAULT_PROVIDER_TIMEOUT_MS / 2],
    ['the timeout of the source', 30_000, 15_000],
  ])(
    'lets a call wait no longer than half %s',
    async (_, timeoutMs, waitMs) => {
      const { provider, open, asked } = setup({ concurrency: 1, timeoutMs });
      void provider.fetch('1');
      const sent: boolean[] = [];
      const left = watch(
        provider.fetch('2', { onSent: (value) => sent.push(value) }),
      );

      await jest.advanceTimersByTimeAsync(waitMs - 1);
      expect(left.response).toBeUndefined();
      await jest.advanceTimersByTimeAsync(1);

      expect(left.response).toEqual(timedOut);
      expect(sent).toEqual([false]);
      expect(warned.mock.calls).toEqual([
        ['A call to "demo" gave up in the queue, the source was not asked'],
      ]);
      expect(jest.getTimerCount()).toBe(0);
      open[0]!.resolve(found);
      await settle();
      expect(asked()).toEqual(['1']);
    },
  );

  it('keeps no timer for a call that got its slot in time', async () => {
    const { provider, open, asked } = setup({ concurrency: 1 });
    void provider.fetch('1');
    void provider.fetch('2');
    await jest.advanceTimersByTimeAsync(DEFAULT_PROVIDER_TIMEOUT_MS / 2 - 1);

    open[0]!.resolve(found);
    await settle();

    expect(asked()).toEqual(['1', '2']);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('stays silent when a call that had waited is aborted later', async () => {
    const { provider, open, asked } = setup({ concurrency: 1 });
    const caller = new AbortController();
    void provider.fetch('1');
    void provider.fetch('2', { signal: caller.signal });
    open[0]!.resolve(found);
    await settle();
    expect(asked()).toEqual(['1', '2']);

    caller.abort();

    expect(warned).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5, Number.NaN, Infinity])(
    'rejects a concurrency of %d',
    (concurrency) => {
      expect(() => setup({ concurrency })).toThrow(/concurrency of "demo"/);
    },
  );

  it('does not ask the source for a caller that had given up', async () => {
    const { provider, fetch } = setup();

    await expect(
      provider.fetch('1', { signal: AbortSignal.abort() }),
    ).resolves.toEqual(timedOut);
    expect(fetch).not.toHaveBeenCalled();
    expect(warned).not.toHaveBeenCalled();
  });

  it('keeps the slot of an aborted call until the source ends it', async () => {
    const { provider, open, asked } = setup({ concurrency: 1 });
    const caller = new AbortController();
    void provider.fetch('1', { signal: caller.signal });
    void provider.fetch('2');

    caller.abort();
    await settle();
    expect(asked()).toEqual(['1']);

    open[0]!.resolve(timedOut);
    await settle();
    expect(asked()).toEqual(['1', '2']);
  });

  it('refuses a call at once when the queue is full', async () => {
    const { provider, fetch } = setup({ concurrency: 1 });
    for (let i = 0; i <= MAX_QUEUED_CALLS; i += 1) void provider.fetch('1');
    expect(warned).not.toHaveBeenCalled();

    await expect(provider.fetch('12345678')).resolves.toEqual(timedOut);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(warned.mock.calls).toEqual([
      ['The queue of "demo" is full, a call was refused'],
    ]);
  });

  it('makes room in the queue for a call that left it', async () => {
    const { provider } = setup({ concurrency: 1 });
    const caller = new AbortController();
    void provider.fetch('1');
    void provider.fetch('2', { signal: caller.signal });
    for (let i = 1; i < MAX_QUEUED_CALLS; i += 1) void provider.fetch('3');

    caller.abort();
    const next = watch(provider.fetch('4'));
    await settle();

    expect(next.response).toBeUndefined();
  });

  describe('under the retries', () => {
    const down = httpFailure(503);
    const PAUSE_MS = RETRY_BASE_DELAY_MS / 2;

    /** One slot, so that any second call has to wait. */
    function retrying() {
      jest.useFakeTimers();
      const context = setup({ concurrency: 1 });
      const retried = new RetryProvider(context.provider, () => 0.5);
      return { ...context, retried };
    }

    const retries = () =>
      warned.mock.calls.filter(([message]) =>
        String(message).startsWith('Retrying'),
      );

    it('ends the wait of an attempt at half of its timeout', async () => {
      const { provider, retried, asked } = retrying();
      // Ignores the signal, so the only slot is never freed.
      void provider.fetch('1');
      const waiting = watch(retried.fetch('2'));

      await jest.advanceTimersByTimeAsync(DEFAULT_PROVIDER_TIMEOUT_MS / 2);

      expect(waiting.response).toEqual(timedOut);
      expect(asked()).toEqual(['1']);
      expect(retries()).toEqual([]);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('does not repeat a call refused by a full queue', async () => {
      const { provider, retried } = retrying();
      for (let i = 0; i <= MAX_QUEUED_CALLS; i += 1) void provider.fetch('1');
      // One for each call that waits.
      const waiting = jest.getTimerCount();

      const refused = watch(retried.fetch('2'));
      await jest.advanceTimersByTimeAsync(0);

      expect(refused.response).toEqual(timedOut);
      expect(retries()).toEqual([]);
      expect(warned).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(waiting);
    });

    it.each([
      ['refused by a full queue', MAX_QUEUED_CALLS, 0],
      ['that waited out its time', 0, DEFAULT_PROVIDER_TIMEOUT_MS / 2],
    ])('gives the first failure for a retry %s', async (_, waiting, waitMs) => {
      const { provider, retried, open, asked } = retrying();
      const answer = watch(retried.fetch('1'));
      // Takes the slot during the pause and keeps it.
      void provider.fetch('2');
      open[0]!.resolve(down);
      await jest.advanceTimersByTimeAsync(0);
      for (let i = 0; i < waiting; i += 1) void provider.fetch('3');

      await jest.advanceTimersByTimeAsync(PAUSE_MS + waitMs);

      expect(answer.response).toEqual(down);
      expect(asked()).toEqual(['1', '2']);
    });

    it('repeats a call that reached the source after a wait', async () => {
      const { provider, retried, open, asked } = retrying();
      void provider.fetch('1');
      const answer = watch(retried.fetch('2'));
      open[0]!.resolve(found);
      await jest.advanceTimersByTimeAsync(0);

      open[1]!.resolve(down);
      await jest.advanceTimersByTimeAsync(PAUSE_MS);
      open[2]!.resolve(found);
      await jest.advanceTimersByTimeAsync(0);

      expect(answer.response).toEqual(found);
      expect(asked()).toEqual(['1', '2', '2']);
    });

    it('gives the slot to a waiting call during the pause', async () => {
      jest.useFakeTimers();
      const { provider, open, asked } = setup({ concurrency: 1 });
      const retried = new RetryProvider(provider, () => 0.5);
      void retried.fetch('1');
      void retried.fetch('2');

      open[0]!.resolve(timedOut);
      await jest.advanceTimersByTimeAsync(0);

      expect(asked()).toEqual(['1', '2']);
    });
  });
});
