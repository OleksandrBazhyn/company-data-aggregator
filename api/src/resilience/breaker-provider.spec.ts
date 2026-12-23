import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { httpFailure } from '../providers/http-failure.js';
import {
  type CompanyDataProvider,
  DEFAULT_PROVIDER_TIMEOUT_MS,
  type ProviderResponse,
} from '../providers/provider.interface.js';
import {
  type BreakerOptions,
  BreakerProvider,
  DEFAULT_BREAKER_FAILURES,
  DEFAULT_BREAKER_PAUSE_SEC,
} from './breaker-provider.js';
import { LimitProvider } from './limit-provider.js';
import { RETRY_BASE_DELAY_MS, RetryProvider } from './retry-provider.js';
import { SnapshotProvider } from './snapshot-provider.js';

const CODE = '12345678';
const fetchedAt = '2026-01-01T00:00:00.000Z';
const PAUSE_MS = DEFAULT_BREAKER_PAUSE_SEC * 1000;
const RETRY_PAUSE_MS = RETRY_BASE_DELAY_MS / 2;

const found: ProviderResponse = {
  status: 'found',
  fetchedAt,
  data: { name: 'live' },
};
const notFound: ProviderResponse = { status: 'not_found', fetchedAt };
const unknown: ProviderResponse = { status: 'unknown', fetchedAt };
const down = httpFailure(503);
const forbidden = httpFailure(403);
const garbled = httpFailure(404);
const ourFault = httpFailure(401);
const timedOut: ProviderResponse = {
  status: 'failed',
  errorClass: 'transient',
  reason: 'timeout',
};

/** Lets every pending promise continue. */
const settle = () => jest.advanceTimersByTimeAsync(0);

function setup({
  concurrency,
  timeoutMs,
}: { concurrency?: number; timeoutMs?: number } = {}) {
  let time = 0;
  const fetch = jest.fn<CompanyDataProvider['fetch']>();
  const source: CompanyDataProvider = {
    name: 'demo',
    categories: ['name'],
    ttl: { freshSec: 600, staleSec: 3600 },
    role: 'primary',
    timeoutMs,
    concurrency,
    fetch,
  };
  const breaker = new BreakerProvider(
    source,
    { failures: DEFAULT_BREAKER_FAILURES, pauseMs: PAUSE_MS },
    () => time,
  );
  return {
    source,
    fetch,
    breaker,
    pass: (ms: number) => (time += ms),
  };
}

/** A source call that stays open until the test ends it. */
function held(fetch: jest.Mock<CompanyDataProvider['fetch']>) {
  const call = {} as {
    resolve: (response: ProviderResponse) => void;
    reject: (error: Error) => void;
  };
  fetch.mockImplementationOnce(
    () =>
      new Promise((resolve, reject) => {
        call.resolve = resolve;
        call.reject = reject;
      }),
  );
  return call;
}

async function ask(
  provider: CompanyDataProvider,
  fetch: jest.Mock<CompanyDataProvider['fetch']>,
  ...responses: ProviderResponse[]
) {
  for (const response of responses) {
    fetch.mockResolvedValueOnce(response);
    await provider.fetch(CODE);
  }
}

const times = (count: number, response: ProviderResponse) =>
  Array<ProviderResponse>(count).fill(response);

const opening = times(DEFAULT_BREAKER_FAILURES, down);

describe('BreakerProvider', () => {
  let warned: jest.Spied<Logger['warn']>;
  let logged: jest.Spied<Logger['log']>;

  beforeEach(() => {
    jest.useFakeTimers();
    warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    logged = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('has the thresholds of D-13 by default', () => {
    expect([DEFAULT_BREAKER_FAILURES, DEFAULT_BREAKER_PAUSE_SEC]).toEqual([
      5, 60,
    ]);
  });

  it('describes itself as the source', () => {
    const { breaker, source } = setup({ concurrency: 2, timeoutMs: 100 });

    expect(breaker).toMatchObject({
      name: source.name,
      categories: source.categories,
      ttl: source.ttl,
      role: source.role,
      timeoutMs: 100,
      concurrency: 2,
    });
  });

  it('opens after 5 failures in a row and stops asking the source', async () => {
    const { breaker, fetch } = setup();

    await ask(breaker, fetch, ...times(4, down));
    expect(breaker.state).toBe('closed');
    await ask(breaker, fetch, down);

    expect(breaker.state).toBe('open');
    await expect(breaker.fetch(CODE)).resolves.toEqual(down);
    await expect(breaker.fetch(CODE, { refresh: true })).resolves.toEqual(down);
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it('gives the failure that opened it', async () => {
    const { breaker, fetch } = setup();

    await ask(breaker, fetch, down, timedOut, garbled, down, forbidden);

    await expect(breaker.fetch(CODE)).resolves.toEqual(forbidden);
  });

  it.each([
    ['blocked', forbidden],
    ['bad_content', garbled],
    ['a timeout', timedOut],
  ])('counts %s as a failure', async (_, failure) => {
    const { breaker, fetch } = setup();

    await ask(breaker, fetch, ...times(DEFAULT_BREAKER_FAILURES, failure));

    expect(breaker.state).toBe('open');
  });

  it('counts a rejection of the provider and passes it on', async () => {
    const { breaker, fetch } = setup();
    fetch.mockRejectedValue(new Error('bug'));

    for (let i = 0; i < DEFAULT_BREAKER_FAILURES; i += 1) {
      await expect(breaker.fetch(CODE)).rejects.toThrow('bug');
    }

    await expect(breaker.fetch(CODE)).resolves.toEqual({
      status: 'failed',
      errorClass: 'bad_content',
      reason: 'parse',
    });
    expect(fetch).toHaveBeenCalledTimes(DEFAULT_BREAKER_FAILURES);
  });

  it.each([
    ['found', found],
    ['not_found', notFound],
    ['unknown', unknown],
  ])('starts counting again after %s', async (_, answer) => {
    const { breaker, fetch } = setup();

    await ask(breaker, fetch, ...times(4, down), answer, ...times(4, down));

    expect(breaker.state).toBe('closed');
  });

  it('neither counts our_fault nor starts again after it', async () => {
    const { breaker, fetch } = setup();

    await ask(breaker, fetch, ...times(10, ourFault));
    expect(breaker.state).toBe('closed');
    await ask(breaker, fetch, ...times(4, down), ourFault);
    expect(breaker.state).toBe('closed');
    await ask(breaker, fetch, down);

    expect(breaker.state).toBe('open');
  });

  describe('after the pause', () => {
    async function open() {
      const context = setup();
      await ask(context.breaker, context.fetch, ...opening);
      context.fetch.mockClear();
      return context;
    }

    it('stays open until the whole pause is over', async () => {
      const { breaker, fetch, pass } = await open();

      pass(PAUSE_MS - 1);

      await expect(breaker.fetch(CODE)).resolves.toEqual(down);
      expect(fetch).not.toHaveBeenCalled();
    });

    it.each([
      ['found', found],
      ['not_found', notFound],
      ['unknown', unknown],
    ])('closes when the only trial gets %s', async (_, answer) => {
      const { breaker, fetch, pass } = await open();
      pass(PAUSE_MS);
      const trial = held(fetch);

      const first = breaker.fetch(CODE);
      expect(breaker.state).toBe('half-open');
      await expect(breaker.fetch(CODE)).resolves.toEqual(down);
      expect(fetch).toHaveBeenCalledTimes(1);
      trial.resolve(answer);

      await expect(first).resolves.toEqual(answer);
      expect(breaker.state).toBe('closed');
      // The count starts from zero.
      await ask(breaker, fetch, ...times(4, down));
      expect(breaker.state).toBe('closed');
    });

    it('opens for another pause when the trial fails', async () => {
      const { breaker, fetch, pass } = await open();
      pass(PAUSE_MS);

      await ask(breaker, fetch, forbidden);
      expect(breaker.state).toBe('open');
      pass(PAUSE_MS - 1);
      await expect(breaker.fetch(CODE)).resolves.toEqual(forbidden);
      expect(fetch).toHaveBeenCalledTimes(1);

      pass(1);
      await ask(breaker, fetch, found);
      expect(breaker.state).toBe('closed');
    });

    it('tries again with the next call after our_fault', async () => {
      const { breaker, fetch, pass } = await open();
      pass(PAUSE_MS);

      await ask(breaker, fetch, ourFault);
      expect(breaker.state).toBe('half-open');
      await ask(breaker, fetch, down);

      expect(breaker.state).toBe('open');
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('opens again when the trial is rejected', async () => {
      const { breaker, fetch, pass } = await open();
      pass(PAUSE_MS);
      fetch.mockRejectedValueOnce(new Error('bug'));

      await expect(breaker.fetch(CODE)).rejects.toThrow('bug');

      expect(breaker.state).toBe('open');
    });
  });

  it('measures the pause by a clock that the system time cannot move', async () => {
    const { source, fetch } = setup();
    const breaker = new BreakerProvider(source, {
      failures: DEFAULT_BREAKER_FAILURES,
      pauseMs: PAUSE_MS,
    });
    await ask(breaker, fetch, ...opening);

    jest.setSystemTime(Date.now() + 2 * PAUSE_MS);
    await expect(breaker.fetch(CODE)).resolves.toEqual(down);
    jest.setSystemTime(Date.now() - 4 * PAUSE_MS);
    jest.advanceTimersByTime(PAUSE_MS);
    await ask(breaker, fetch, found);

    expect(breaker.state).toBe('closed');
  });

  describe('a source that is aborted', () => {
    it('counts the failure at once, not when the source answers', async () => {
      const { breaker, fetch } = setup();
      for (let i = 0; i < DEFAULT_BREAKER_FAILURES; i += 1) {
        const deadline = new AbortController();
        fetch.mockReturnValueOnce(new Promise(() => undefined));
        void breaker.fetch(CODE, { signal: deadline.signal });
        deadline.abort();
      }

      await expect(breaker.fetch(CODE)).resolves.toEqual(timedOut);
      expect(breaker.state).toBe('open');
    });

    it.each([
      ['an answer', (c: ReturnType<typeof held>) => c.resolve(found)],
      ['a failure', (c: ReturnType<typeof held>) => c.resolve(down)],
      ['a rejection', (c: ReturnType<typeof held>) => c.reject(new Error())],
    ])('ignores %s that comes after the abort', async (_, end) => {
      const { breaker, fetch } = setup();
      await ask(breaker, fetch, ...times(3, down));
      const call = held(fetch);
      const deadline = new AbortController();
      const answer = breaker
        .fetch(CODE, { signal: deadline.signal })
        .catch(() => undefined);

      deadline.abort();
      end(call);
      await answer;

      // Four failures: neither reset by a late answer nor counted twice.
      expect(breaker.state).toBe('closed');
      await ask(breaker, fetch, down);
      expect(breaker.state).toBe('open');
    });
  });

  it.each([
    ['success', found],
    ['failure', forbidden],
  ])(
    'ignores a late %s of a call made before it opened',
    async (_, response) => {
      const { breaker, fetch, pass } = setup();
      const early = held(fetch);
      const answer = breaker.fetch(CODE);
      await ask(breaker, fetch, ...opening);
      pass(PAUSE_MS / 2);

      early.resolve(response);
      await answer;

      expect(breaker.state).toBe('open');
      await expect(breaker.fetch(CODE)).resolves.toEqual(down);
      // The pause was not started again.
      pass(PAUSE_MS / 2);
      await ask(breaker, fetch, found);
      expect(breaker.state).toBe('closed');
    },
  );

  it('logs each change of state with the source and the failure', async () => {
    const { breaker, fetch, pass } = setup();

    await ask(breaker, fetch, ...opening);
    await breaker.fetch(CODE);
    pass(PAUSE_MS);
    await ask(breaker, fetch, forbidden);
    pass(PAUSE_MS);
    await ask(breaker, fetch, found);

    expect(warned.mock.calls).toEqual([
      ['The breaker of "demo" opened for 60 s after transient/http'],
      ['The breaker of "demo" opened for 60 s after blocked/auth'],
    ]);
    expect(logged.mock.calls).toEqual([
      ['The breaker of "demo" is half-open after transient/http'],
      ['The breaker of "demo" is half-open after blocked/auth'],
      ['The breaker of "demo" closed, the last failure was blocked/auth'],
    ]);
  });

  describe('under the limit and the retries', () => {
    function chain(options?: Parameters<typeof setup>[0]) {
      const context = setup(options);
      const provider = new RetryProvider(
        new LimitProvider(context.breaker),
        () => 0.5,
      );
      return { ...context, provider };
    }

    async function lookup(provider: CompanyDataProvider) {
      const answer = provider.fetch(CODE);
      await jest.advanceTimersByTimeAsync(RETRY_PAUSE_MS);
      return answer;
    }

    it('neither retries nor logs a retry against an open breaker', async () => {
      const { provider, fetch } = chain();
      fetch.mockResolvedValue(down);
      await lookup(provider);
      await lookup(provider);
      warned.mockClear();

      // The 5th failure opens the breaker: no second attempt.
      await expect(provider.fetch(CODE)).resolves.toEqual(down);
      await expect(provider.fetch(CODE)).resolves.toEqual(down);

      expect(fetch).toHaveBeenCalledTimes(DEFAULT_BREAKER_FAILURES);
      expect(warned.mock.calls).toEqual([
        ['The breaker of "demo" opened for 60 s after transient/http'],
      ]);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('gives the first failure if it opens during the pause', async () => {
      const { provider, breaker, fetch } = chain();
      fetch.mockResolvedValueOnce(timedOut);
      const answer = provider.fetch(CODE);
      await settle();

      await ask(breaker, fetch, ...times(4, forbidden));
      await jest.advanceTimersByTimeAsync(RETRY_PAUSE_MS);

      await expect(answer).resolves.toEqual(timedOut);
      expect(fetch).toHaveBeenCalledTimes(5);
    });

    it('does not ask for a call that was waiting when it opened', async () => {
      const { provider, fetch } = chain({ concurrency: 1 });
      fetch.mockResolvedValue(forbidden);
      for (let i = 0; i < 4; i += 1) await provider.fetch(CODE);
      const fifth = held(fetch);
      const running = provider.fetch(CODE);
      const waiting = provider.fetch(CODE);

      fifth.resolve(forbidden);

      await expect(running).resolves.toEqual(forbidden);
      await expect(waiting).resolves.toEqual(forbidden);
      expect(fetch).toHaveBeenCalledTimes(5);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('gives the first failure if the retry is refused in the queue', async () => {
      const { provider, breaker, fetch } = chain({ concurrency: 1 });
      fetch.mockResolvedValueOnce(timedOut);
      const answer = provider.fetch(CODE);
      await settle();
      await ask(breaker, fetch, ...times(3, forbidden));
      const fifth = held(fetch);
      const other = provider.fetch(CODE);

      // The retry waits for the slot, and the breaker opens meanwhile.
      await jest.advanceTimersByTimeAsync(RETRY_PAUSE_MS);
      fifth.resolve(forbidden);

      await expect(other).resolves.toEqual(forbidden);
      await expect(answer).resolves.toEqual(timedOut);
      expect(fetch).toHaveBeenCalledTimes(5);
    });

    it('does not wait for a slot while open', async () => {
      const { provider, breaker, fetch } = chain({ concurrency: 1 });
      const stuck = held(fetch);
      void provider.fetch(CODE);
      await ask(breaker, fetch, ...opening);

      // Answered with no timer advanced, though the only slot is taken.
      await expect(provider.fetch(CODE)).resolves.toEqual(down);
      stuck.resolve(found);
    });

    it('does not count the calls that the limit refused', async () => {
      const { provider, breaker, fetch } = chain({ concurrency: 1 });
      // Ignores the signal, so the slot is never freed.
      fetch.mockReturnValue(new Promise(() => undefined));

      const answers = Promise.all(
        Array.from({ length: 10 }, () => provider.fetch(CODE)),
      );
      await jest.advanceTimersByTimeAsync(
        2 * DEFAULT_PROVIDER_TIMEOUT_MS + RETRY_BASE_DELAY_MS,
      );
      await answers;

      expect(breaker.state).toBe('closed');
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('opens on a hung source as the attempts give up', async () => {
      // Slots for the retries too: the hung calls never free theirs.
      const { provider, breaker, fetch } = chain({ concurrency: 10 });
      fetch.mockReturnValue(new Promise(() => undefined));

      const answers = Promise.all([1, 2, 3].map(() => provider.fetch(CODE)));
      await jest.advanceTimersByTimeAsync(DEFAULT_PROVIDER_TIMEOUT_MS);

      // Three timeouts so far, the retries of which are the other two.
      expect(breaker.state).toBe('closed');
      await jest.advanceTimersByTimeAsync(
        DEFAULT_PROVIDER_TIMEOUT_MS + RETRY_BASE_DELAY_MS,
      );
      await answers;
      expect(breaker.state).toBe('open');
    });

    /** A source that answers after `delayMs` and stops when aborted. */
    function loaded(delayMs: number) {
      const context = chain();
      context.fetch.mockImplementation(
        (_code, options) =>
          new Promise((resolve) => {
            const done = (response: ProviderResponse) => {
              clearTimeout(timer);
              resolve(response);
            };
            const timer = setTimeout(() => done(found), delayMs);
            options?.signal?.addEventListener('abort', () => done(timedOut));
          }),
      );
      const burst = Promise.all(
        Array.from({ length: 80 }, () => context.provider.fetch(CODE)),
      );
      return { ...context, burst };
    }

    it('stays closed when a healthy slow source gets more than it can do', async () => {
      const { breaker, burst } = loaded(2000);

      await jest.advanceTimersByTimeAsync(60_000);
      const answers = await burst;

      expect(breaker.state).toBe('closed');
      // Two rounds of 4 calls fit into the time a call may wait.
      expect(answers.filter((a) => a.status === 'found')).toHaveLength(8);
      expect(warned).not.toHaveBeenCalledWith(
        expect.stringContaining('opened'),
      );
      expect(jest.getTimerCount()).toBe(0);
    });

    it('still opens on a hung source under the same load', async () => {
      const { breaker, fetch, burst } = loaded(60_000);

      await jest.advanceTimersByTimeAsync(
        2 * DEFAULT_PROVIDER_TIMEOUT_MS + RETRY_BASE_DELAY_MS,
      );
      await burst;

      expect(breaker.state).toBe('open');
      expect(fetch.mock.calls.length).toBeLessThanOrEqual(8);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('lets a snapshot stand in while open', async () => {
      const { provider, fetch } = chain();
      const source = new SnapshotProvider(
        provider,
        {
          load: () => Promise.resolve({ data: { name: 'old' }, fetchedAt }),
          save: () => Promise.resolve(),
          delete: () => Promise.resolve(),
        },
        () => new Date(fetchedAt),
      );
      fetch.mockResolvedValue(forbidden);
      for (let i = 0; i < DEFAULT_BREAKER_FAILURES; i += 1) {
        await source.fetch(CODE);
      }

      await expect(source.fetch(CODE)).resolves.toEqual({
        status: 'found',
        data: { name: 'old' },
        fetchedAt,
        stale: { errorClass: 'blocked', reason: 'auth' },
      });
      expect(fetch).toHaveBeenCalledTimes(DEFAULT_BREAKER_FAILURES);
    });
  });
});

describe('BreakerProvider onCall', () => {
  function watched() {
    let time = 0;
    const fetch = jest.fn<CompanyDataProvider['fetch']>();
    const onCall = jest.fn<NonNullable<BreakerOptions['onCall']>>();
    const onOpen = jest.fn<NonNullable<BreakerOptions['onOpen']>>();
    const breaker = new BreakerProvider(
      { ...setup().source, fetch },
      { failures: 1, pauseMs: PAUSE_MS, onCall, onOpen },
      () => time,
    );
    return {
      breaker,
      fetch,
      onCall,
      onOpen,
      pass: (ms: number) => (time += ms),
    };
  }

  beforeEach(() => jest.spyOn(Logger.prototype, 'warn').mockReturnValue());
  afterEach(() => jest.restoreAllMocks());

  it('reports the answer of a call and how long it took', async () => {
    const { breaker, fetch, onCall, pass } = watched();
    fetch.mockImplementation(() => {
      pass(120);
      return Promise.resolve(found);
    });

    await breaker.fetch(CODE);

    expect(onCall.mock.calls).toEqual([[found, 120, true]]);
  });

  it('reports nothing for a call kept away from the source', async () => {
    const { breaker, fetch, onCall } = watched();
    fetch.mockResolvedValue(down);

    await breaker.fetch(CODE);
    await breaker.fetch(CODE);

    expect(onCall).toHaveBeenCalledTimes(1);
  });

  it('reports an aborted call once, as a timeout at the abort', async () => {
    const { breaker, fetch, onCall, pass } = watched();
    const call = held(fetch);
    const controller = new AbortController();
    const answer = breaker.fetch(CODE, { signal: controller.signal });

    pass(5000);
    controller.abort();
    pass(1000);
    call.resolve(found);
    await answer;

    expect(onCall.mock.calls).toEqual([[timedOut, 5000, true]]);
  });

  it('reports a rejected call as bad content', async () => {
    const { breaker, fetch, onCall } = watched();
    fetch.mockRejectedValue(new Error('bug'));

    await expect(breaker.fetch(CODE)).rejects.toThrow('bug');

    expect(onCall.mock.calls).toEqual([
      [
        { status: 'failed', errorClass: 'bad_content', reason: 'parse' },
        0,
        true,
      ],
    ]);
  });

  it('marks the outcome of a call older than the latest opening', async () => {
    const { breaker, fetch, onCall } = watched();
    const slow = held(fetch);
    fetch.mockResolvedValue(down);
    const answer = breaker.fetch(CODE);
    await breaker.fetch(CODE);

    slow.resolve(found);
    await answer;

    expect(onCall).toHaveBeenLastCalledWith(found, 0, false);
  });

  it('tells of every opening with the failure behind it, after the call', async () => {
    const { breaker, fetch, onCall, onOpen, pass } = watched();
    fetch.mockResolvedValue(down);

    await breaker.fetch(CODE);
    await breaker.fetch(CODE);
    pass(PAUSE_MS);
    await breaker.fetch(CODE);

    expect(onOpen.mock.calls).toEqual([[down], [down]]);
    expect(onCall.mock.invocationCallOrder[0]).toBeLessThan(
      onOpen.mock.invocationCallOrder[0]!,
    );
  });
});

describe('BreakerProvider.state', () => {
  beforeEach(() => jest.spyOn(Logger.prototype, 'warn').mockReturnValue());
  afterEach(() => jest.restoreAllMocks());

  it('is half-open once the pause is over, before any call', async () => {
    const { breaker, fetch, pass } = setup();
    await ask(breaker, fetch, ...opening);

    pass(PAUSE_MS - 1);
    expect(breaker.state).toBe('open');
    pass(1);
    expect(breaker.state).toBe('half-open');
  });
});
