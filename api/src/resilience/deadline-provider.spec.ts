import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { CompaniesService } from '../companies/companies.service.js';
import { MetricsService } from '../metrics/metrics.service.js';
import { httpFailure } from '../providers/http-failure.js';
import type {
  CompanyDataProvider,
  ProviderResponse,
} from '../providers/provider.interface.js';
import { type CacheEntry, CachedProvider } from './cached-provider.js';
import { DeadlineProvider } from './deadline-provider.js';
import { MemoryStore } from './memory-store.js';
import { RetryProvider } from './retry-provider.js';
import { SingleFlightProvider } from './single-flight-provider.js';
import {
  RECALL_TIMEOUT_MS,
  SNAPSHOT_READ_TIMEOUT_MS,
  SnapshotProvider,
} from './snapshot-provider.js';
import type { Snapshot, SnapshotStore } from './snapshot-store.js';

const CODE = '12345678';
const DEADLINE_MS = 10_000;
const START = Date.UTC(2026, 0, 1);
const fetchedAt = new Date(START).toISOString();
const STALE_SEC = 3600;

const found = (name: string) =>
  ({ status: 'found', fetchedAt, data: { name } }) satisfies ProviderResponse;
const timedOut: ProviderResponse = {
  status: 'failed',
  errorClass: 'transient',
  reason: 'timeout',
};
const withheld = { ...timedOut, noStandIn: true };
const staleAfterDeadline: ProviderResponse = {
  ...found('saved'),
  stale: { errorClass: 'transient', reason: 'timeout' },
};
const hang = () => new Promise<never>(() => undefined);

/** The stack of the application over a source with a long timeout of its own. */
function setup({ name = 'demo', saved = true } = {}) {
  const rows = new Map<string, Snapshot>();
  if (saved) rows.set(CODE, { data: { name: 'saved' }, fetchedAt });
  const store = {
    rows,
    load: jest.fn<SnapshotStore['load']>((_, code) =>
      Promise.resolve(rows.get(code)),
    ),
    save: jest.fn<SnapshotStore['save']>((_, code, snapshot) => {
      rows.set(code, snapshot);
      return Promise.resolve();
    }),
    delete: jest.fn<SnapshotStore['delete']>((_, code) => {
      rows.delete(code);
      return Promise.resolve();
    }),
  };
  const calls: ((response: ProviderResponse) => void)[] = [];
  const fetch = jest.fn<CompanyDataProvider['fetch']>(
    () => new Promise((answer) => calls.push(answer)),
  );
  const source: CompanyDataProvider = {
    name,
    categories: ['name'],
    ttl: { freshSec: 600, staleSec: STALE_SEC },
    role: 'primary',
    timeoutMs: 30_000,
    fetch,
  };
  const snapshot = new SnapshotProvider(new RetryProvider(source), store);
  const provider = new DeadlineProvider(
    new SingleFlightProvider(
      new CachedProvider(snapshot, new MemoryStore<CacheEntry>()),
    ),
    snapshot,
    DEADLINE_MS,
  );
  return { provider, store, fetch, calls };
}

function watch<T>(promise: Promise<T>) {
  const state: { value?: T } = {};
  void promise.then((value) => {
    state.value = value;
  });
  return state;
}

const advance = (ms: number) => jest.advanceTimersByTimeAsync(ms);

describe('DeadlineProvider', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: START });
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('answers with the snapshot exactly at the deadline', async () => {
    const { provider } = setup();
    const answer = watch(provider.fetch(CODE));

    await advance(DEADLINE_MS - 1);
    expect(answer.value).toBeUndefined();
    await advance(1);

    expect(answer.value).toEqual(staleAfterDeadline);
  });

  it('answers with a timeout when there is no snapshot', async () => {
    const { provider } = setup({ saved: false });
    const answer = watch(provider.fetch(CODE));

    await advance(DEADLINE_MS);

    expect(answer.value).toEqual(timedOut);
  });

  it('serves no snapshot older than staleSec', async () => {
    const { provider, store } = setup();
    store.rows.set(CODE, {
      data: { name: 'saved' },
      fetchedAt: new Date(START - STALE_SEC * 1000).toISOString(),
    });
    const answer = watch(provider.fetch(CODE));

    await advance(DEADLINE_MS);

    expect(answer.value).toEqual(timedOut);
  });

  it('lets the call go on and caches and stores its answer', async () => {
    const { provider, calls, fetch, store } = setup();
    const late = watch(provider.fetch(CODE));
    await advance(DEADLINE_MS);
    expect(late.value).toEqual(staleAfterDeadline);
    expect(fetch.mock.calls[0]![1]?.signal?.aborted).toBe(false);

    calls[0]!(found('live'));
    await advance(0);

    expect(store.rows.get(CODE)).toEqual({ data: { name: 'live' }, fetchedAt });
    await expect(provider.fetch(CODE)).resolves.toEqual({
      ...found('live'),
      cached: true,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not cache what it answered at the deadline', async () => {
    const { provider, fetch } = setup();
    void provider.fetch(CODE);
    await advance(DEADLINE_MS);

    const next = watch(provider.fetch(CODE));
    await advance(0);

    // It waits for the call still running instead of repeating the old data.
    expect(next.value).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('gives the snapshot to a refresh too', async () => {
    const { provider } = setup();
    const answer = watch(provider.fetch(CODE, { refresh: true }));

    await advance(DEADLINE_MS);

    expect(answer.value).toEqual(staleAfterDeadline);
  });

  it('does not read a snapshot for a source that answers in time', async () => {
    const { provider, calls, store } = setup();
    const answer = provider.fetch(CODE);
    await advance(DEADLINE_MS - SNAPSHOT_READ_TIMEOUT_MS - 1);
    calls[0]!(found('live'));

    await expect(answer).resolves.toEqual(found('live'));
    await advance(DEADLINE_MS);
    expect(store.load).not.toHaveBeenCalled();
  });

  it.each([
    ['our_fault', httpFailure(401)],
    ['unknown', { status: 'unknown', fetchedAt } as ProviderResponse],
  ])(
    'gives no snapshot for %s that arrives after the read',
    async (_, response) => {
      const { provider, calls, store } = setup();
      const answer = provider.fetch(CODE);
      await advance(DEADLINE_MS - 1);
      expect(store.load).toHaveBeenCalled();
      calls[0]!(response);

      await expect(answer).resolves.toEqual(response);
    },
  );

  it('takes a snapshot that needs as long as a read may', async () => {
    const { provider, store } = setup();
    store.load.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(
            () => resolve(store.rows.get(CODE)),
            SNAPSHOT_READ_TIMEOUT_MS - 1,
          ),
        ),
    );
    const answer = watch(provider.fetch(CODE));

    await advance(DEADLINE_MS);

    expect(answer.value).toEqual(staleAfterDeadline);
  });

  it('does not wait past the deadline for a hung read', async () => {
    const { provider, store } = setup();
    store.load.mockImplementation(hang);
    const answer = watch(provider.fetch(CODE));

    await advance(DEADLINE_MS);

    expect(answer.value).toEqual(timedOut);
  });

  describe('when the source rejects our request only after the deadline', () => {
    const OTHER = '87654321';
    const rejected = httpFailure(401);

    /** Another company: the key belongs to the source, not to a code. */
    async function answeredLate(response: ProviderResponse) {
      const context = setup();
      void context.provider.fetch(OTHER);
      await advance(DEADLINE_MS);
      context.calls[0]!(response);
      await advance(0);
      return context;
    }

    /** What the next client gets while the source is silent again. */
    async function atDeadline({ provider }: ReturnType<typeof setup>) {
      const answer = watch(provider.fetch(CODE, { refresh: true }));
      await advance(DEADLINE_MS);
      return answer.value;
    }

    /** A call for yet another company that the source answers at once. */
    async function answer(
      { provider, calls }: ReturnType<typeof setup>,
      response: ProviderResponse,
    ) {
      const done = provider.fetch('11111111', { refresh: true });
      calls.at(-1)!(response);
      await advance(1000);
      // A transient failure is asked for twice.
      calls.at(-1)!(response);
      await done;
    }

    it('gives no snapshot from then on', async () => {
      const context = await answeredLate(rejected);

      await expect(atDeadline(context)).resolves.toEqual(withheld);
    });

    // A rejected input says something about one code, not about our access.
    it.each([400, 422])(
      'keeps giving it after %i for another code',
      async (status) => {
        const context = await answeredLate(httpFailure(status));

        await expect(atDeadline(context)).resolves.toEqual(staleAfterDeadline);
      },
    );

    it.each([400, 422])('still gives none after %i', async (status) => {
      const context = await answeredLate(rejected);
      await answer(context, httpFailure(status));

      await expect(atDeadline(context)).resolves.toEqual(withheld);
    });

    it.each([
      ['transient', httpFailure(503)],
      ['blocked', httpFailure(403)],
      ['bad_content', httpFailure(404)],
    ])('still gives none after a %s failure', async (_, failure) => {
      const context = await answeredLate(rejected);
      await answer(context, failure);

      await expect(atDeadline(context)).resolves.toEqual(withheld);
    });

    it.each([
      ['found', found('other')],
      ['not_found', { status: 'not_found', fetchedAt } as ProviderResponse],
      ['unknown', { status: 'unknown', fetchedAt } as ProviderResponse],
    ])('gives it again once the source answers %s', async (_, response) => {
      const context = await answeredLate(rejected);
      await answer(context, response);

      await expect(atDeadline(context)).resolves.toEqual(staleAfterDeadline);
    });

    it('is not fooled by an older call that succeeds afterwards', async () => {
      const context = setup();
      void context.provider.fetch('11111111');
      void context.provider.fetch(OTHER);
      context.calls[1]!(rejected);
      context.calls[0]!(found('older'));
      await advance(0);
      const answer = watch(context.provider.fetch(CODE));

      await advance(DEADLINE_MS);

      expect(answer.value).toEqual(withheld);
    });

    it('drops the snapshot it has already read', async () => {
      const { provider, calls, store } = setup();
      const answer = watch(provider.fetch(CODE));
      await advance(DEADLINE_MS - 1);
      expect(store.load).toHaveBeenCalled();

      void provider.fetch(OTHER);
      calls[1]!(rejected);
      await advance(1);

      expect(answer.value).toEqual(withheld);
    });
  });

  it.each([
    ['deleted', (): Promise<void> => Promise.resolve()],
    ['still being deleted', hang],
  ])(
    'drops the snapshot it has read once the company is %s',
    async (_, remove) => {
      const { provider, calls, store } = setup();
      store.delete.mockImplementation(remove);
      const answer = watch(provider.fetch(CODE));
      await advance(DEADLINE_MS - 1);
      expect(store.load).toHaveBeenCalled();

      const refreshed = provider.fetch(CODE, { refresh: true });
      calls[1]!({ status: 'not_found', fetchedAt });
      await refreshed;
      await advance(1);

      expect(answer.value).toEqual(withheld);
    },
  );

  it('warns, without the code, when the deadline wins', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn');
    const { provider, calls } = setup();
    const quick = provider.fetch('11111111');
    calls[0]!(found('quick'));
    await quick;
    expect(warn).not.toHaveBeenCalled();

    void provider.fetch(CODE);
    await advance(DEADLINE_MS);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0])).toContain('"demo"');
    expect(String(warn.mock.calls[0])).not.toContain(CODE);
  });

  it('is one deadline for all sources of a lookup', async () => {
    const lookup = watch(
      new CompaniesService(
        [setup({ name: 'a' }).provider, setup({ name: 'b' }).provider],
        new MetricsService(),
      ).lookup(CODE),
    );

    await advance(DEADLINE_MS);

    expect(lookup.value?.sources).toMatchObject({
      a: { origin: 'stale', error: 'timeout' },
      b: { origin: 'stale', error: 'timeout' },
    });
  });
});

describe('DeadlineProvider.recall', () => {
  let logged: jest.Spied<Logger['error']>;

  beforeEach(() => {
    jest.useFakeTimers({ now: START });
    logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('gives the stored answer without a call to the source', async () => {
    const { provider, fetch } = setup();

    await expect(provider.recall(CODE)).resolves.toMatchObject({
      data: { name: 'saved' },
      fetchedAt,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('gives up on a slow database well before the deadline', async () => {
    const { provider, store } = setup();
    store.load.mockImplementation(hang);

    const recalled = watch(provider.recall(CODE).then((s) => ({ s })));
    await advance(RECALL_TIMEOUT_MS);

    expect(recalled.value).toEqual({ s: undefined });
    expect(logged).toHaveBeenCalledWith(
      'Snapshot read failed for "demo": SnapshotReadTimeout',
    );
    expect(RECALL_TIMEOUT_MS).toBeLessThan(DEADLINE_MS / 2);
  });

  it('gives nothing when the database fails', async () => {
    const { provider, store } = setup();
    store.load.mockRejectedValue(new Error('down'));

    await expect(provider.recall(CODE)).resolves.toBeUndefined();
  });

  it('gives nothing once the source has refused our access', async () => {
    const { provider, calls } = setup();
    const asked = provider.fetch(CODE);
    await advance(0);
    calls[0]!({ status: 'failed', errorClass: 'our_fault', reason: 'auth' });
    await asked;

    await expect(provider.recall(CODE)).resolves.toBeUndefined();
  });

  it('gives nothing once the source has said it has no such company', async () => {
    const { provider, calls, store } = setup();
    store.delete.mockImplementation(hang);
    const asked = provider.fetch(CODE);
    await advance(0);
    calls[0]!({ status: 'not_found', fetchedAt });
    await asked;

    const recalled = provider.recall(CODE);
    await advance(RECALL_TIMEOUT_MS);

    await expect(recalled).resolves.toBeUndefined();
  });

  it('reads the database once while the source is fresh', async () => {
    const { provider, store } = setup();

    await provider.recall(CODE);
    await advance(599_000);
    await expect(provider.recall(CODE)).resolves.toMatchObject({ fetchedAt });
    expect(store.load).toHaveBeenCalledTimes(1);

    await advance(1000);
    await provider.recall(CODE);
    expect(store.load).toHaveBeenCalledTimes(2);
  });

  it.each<[string, ProviderResponse]>([
    ['not_found', { status: 'not_found', fetchedAt }],
    [
      'a refused login',
      { status: 'failed', errorClass: 'our_fault', reason: 'auth' },
    ],
  ])('takes back what it gave from memory after %s', async (_, response) => {
    const { provider, calls } = setup();
    const before = await provider.recall(CODE);
    expect(before!.stands()).toBe(true);

    const asked = provider.fetch(CODE);
    await advance(0);
    calls[0]!(response);
    await asked;

    expect(before!.stands()).toBe(false);
    await expect(provider.recall(CODE)).resolves.toBeUndefined();
  });

  it('forgets what it kept once the source answers anew', async () => {
    const { provider, calls, store } = setup();
    await provider.recall(CODE);

    const asked = provider.fetch(CODE, { refresh: true });
    await advance(0);
    calls[0]!(found('newer'));
    await asked;

    await expect(provider.recall(CODE)).resolves.toMatchObject({
      data: { name: 'newer' },
    });
    expect(store.load).toHaveBeenCalledTimes(2);
  });
});
