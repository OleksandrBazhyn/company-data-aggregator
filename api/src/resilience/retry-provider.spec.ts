import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { httpFailure } from '../providers/http-failure.js';
import {
  type CompanyDataProvider,
  DEFAULT_PROVIDER_TIMEOUT_MS,
  type ProviderResponse,
} from '../providers/provider.interface.js';
import { RETRY_BASE_DELAY_MS, RetryProvider } from './retry-provider.js';

const CODE = '12345678';
const fetchedAt = '2026-01-01T00:00:00.000Z';

const found: ProviderResponse = {
  status: 'found',
  fetchedAt,
  data: { name: 'live' },
};
const down = httpFailure(503);
const timedOut: ProviderResponse = {
  status: 'failed',
  errorClass: 'transient',
  reason: 'timeout',
};

const hang = () => new Promise<never>(() => undefined);

function setup({
  timeoutMs,
  random = () => 0.5,
}: { timeoutMs?: number; random?: () => number } = {}) {
  const fetch = jest.fn<CompanyDataProvider['fetch']>();
  const source: CompanyDataProvider = {
    name: 'demo',
    categories: ['name'],
    ttl: { freshSec: 600, staleSec: 3600 },
    role: 'primary',
    timeoutMs,
    fetch,
  };
  return { source, fetch, provider: new RetryProvider(source, random) };
}

/** What a promise has resolved to so far. */
function watch(promise: Promise<ProviderResponse>) {
  const state: { response?: ProviderResponse } = {};
  void promise.then((response) => {
    state.response = response;
  });
  return state;
}

const PAUSE_MS = RETRY_BASE_DELAY_MS / 2;

describe('RetryProvider', () => {
  let warned: jest.Spied<Logger['warn']>;

  beforeEach(() => {
    jest.useFakeTimers();
    warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it.each([
    ['the default timeout', undefined, DEFAULT_PROVIDER_TIMEOUT_MS],
    ['the timeout of the source', 30_000, 30_000],
  ])(
    'announces time for two attempts with %s',
    (_, timeoutMs, attemptTimeoutMs) => {
      const { provider, source } = setup({ timeoutMs });

      expect(provider).toMatchObject({
        name: source.name,
        categories: source.categories,
        ttl: source.ttl,
        role: source.role,
        timeoutMs: 2 * attemptTimeoutMs + RETRY_BASE_DELAY_MS,
      });
    },
  );

  it.each([
    ['found', found],
    [
      'a partial answer',
      { ...found, unavailable: ['licenses'] } as ProviderResponse,
    ],
    ['not_found', { status: 'not_found', fetchedAt } as ProviderResponse],
    ['unknown', { status: 'unknown', fetchedAt } as ProviderResponse],
    ['403', httpFailure(403)],
    ['404', httpFailure(404)],
    ['400', httpFailure(400)],
    ['401', httpFailure(401)],
    ['422', httpFailure(422)],
  ])('does not ask again after %s', async (_, response) => {
    const { provider, fetch } = setup();
    fetch.mockResolvedValue(response);

    await expect(provider.fetch(CODE)).resolves.toEqual(response);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(warned).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each([
    ['503', down],
    ['429', httpFailure(429)],
    ['408', httpFailure(408)],
    [
      'a network failure',
      {
        status: 'failed',
        errorClass: 'transient',
        reason: 'network',
      } as ProviderResponse,
    ],
    ['a timeout it reports itself', timedOut],
  ])('asks once more after %s', async (_, failure) => {
    const { provider, fetch } = setup();
    fetch.mockResolvedValueOnce(failure).mockResolvedValue(found);

    const answer = provider.fetch(CODE);
    await jest.advanceTimersByTimeAsync(PAUSE_MS);

    await expect(answer).resolves.toEqual(found);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('gives the second failure and stops there', async () => {
    const { provider, fetch } = setup();
    const second = httpFailure(502);
    fetch.mockResolvedValueOnce(down).mockResolvedValue(second);

    const answer = provider.fetch(CODE);
    await jest.advanceTimersByTimeAsync(PAUSE_MS);

    await expect(answer).resolves.toEqual(second);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each([
    [0.25, RETRY_BASE_DELAY_MS * 0.25],
    [0.75, RETRY_BASE_DELAY_MS * 0.75],
  ])('pauses for a random share %d of the base', async (share, pauseMs) => {
    const { provider, fetch } = setup({ random: () => share });
    fetch.mockResolvedValue(down);

    void provider.fetch(CODE);
    await jest.advanceTimersByTimeAsync(pauseMs - 1);
    expect(fetch).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('logs the retry with the source and the reason, not the code', async () => {
    const { provider, fetch } = setup();
    fetch.mockResolvedValueOnce(down).mockResolvedValue(found);

    void provider.fetch(CODE);
    await jest.advanceTimersByTimeAsync(PAUSE_MS);

    expect(warned.mock.calls).toEqual([
      ['Retrying "demo" after a transient failure (http), attempt 2 of 2'],
    ]);
  });

  it('passes the options to both attempts', async () => {
    const { provider, fetch } = setup();
    fetch.mockResolvedValue(down);

    void provider.fetch(CODE, { refresh: true });
    await jest.advanceTimersByTimeAsync(PAUSE_MS);

    expect(fetch.mock.calls.map(([, options]) => options?.refresh)).toEqual([
      true,
      true,
    ]);
  });

  it.each([
    ['the default timeout', undefined, DEFAULT_PROVIDER_TIMEOUT_MS],
    ['the timeout of the source', 30_000, 30_000],
  ])(
    'gives each attempt at a hung source %s',
    async (_, timeoutMs, expected) => {
      const { provider, fetch } = setup({ timeoutMs });
      const signals: AbortSignal[] = [];
      // Ignores the signal on purpose: the timeout must not depend on the source.
      fetch.mockImplementation((_code, options) => {
        signals.push(options!.signal!);
        return hang();
      });

      const answer = watch(provider.fetch(CODE));
      await jest.advanceTimersByTimeAsync(expected - 1);
      expect(signals.map((s) => s.aborted)).toEqual([false]);
      await jest.advanceTimersByTimeAsync(1);
      expect(signals.map((s) => s.aborted)).toEqual([true]);

      await jest.advanceTimersByTimeAsync(PAUSE_MS);
      expect(signals.map((s) => s.aborted)).toEqual([true, false]);
      await jest.advanceTimersByTimeAsync(expected - 1);
      expect(answer.response).toBeUndefined();

      await jest.advanceTimersByTimeAsync(1);
      expect(answer.response).toEqual(timedOut);
      expect(signals.map((s) => s.aborted)).toEqual([true, true]);
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  it('does not retry a rejection of the provider', async () => {
    const { provider, fetch } = setup();
    fetch.mockRejectedValue(new Error('bug'));

    await expect(provider.fetch(CODE)).rejects.toThrow('bug');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('passes on a rejection of the second attempt', async () => {
    const { provider, fetch } = setup();
    fetch.mockResolvedValueOnce(down).mockRejectedValue(new Error('bug'));

    const outcome = provider.fetch(CODE).catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(PAUSE_MS);

    await expect(outcome).resolves.toEqual(new Error('bug'));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  describe('when the caller gives up', () => {
    it('ends the pause at once and does not ask again', async () => {
      const { provider, fetch } = setup();
      fetch.mockResolvedValue(down);
      const caller = new AbortController();
      const answer = watch(provider.fetch(CODE, { signal: caller.signal }));
      await jest.advanceTimersByTimeAsync(PAUSE_MS - 1);

      caller.abort();
      await jest.advanceTimersByTimeAsync(0);

      expect(answer.response).toEqual(down);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(warned).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    });

    it('cancels the running attempt and does not ask again', async () => {
      const { provider, fetch } = setup();
      let answerSource!: (response: ProviderResponse) => void;
      let signal: AbortSignal | undefined;
      fetch.mockImplementation((_code, options) => {
        signal = options?.signal;
        return new Promise((resolve) => (answerSource = resolve));
      });
      const caller = new AbortController();
      const answer = provider.fetch(CODE, { signal: caller.signal });

      caller.abort();
      expect(signal?.aborted).toBe(true);
      answerSource(timedOut);

      await expect(answer).resolves.toEqual(timedOut);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('makes a single attempt for a caller that had given up', async () => {
      const { provider, fetch } = setup();
      fetch.mockResolvedValue(down);

      await expect(
        provider.fetch(CODE, { signal: AbortSignal.abort() }),
      ).resolves.toEqual(down);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    });
  });
});
