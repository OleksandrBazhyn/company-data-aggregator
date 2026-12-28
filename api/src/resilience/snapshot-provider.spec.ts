import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { CompaniesService } from '../companies/companies.service.js';
import { MetricsService } from '../metrics/metrics.service.js';
import { httpFailure } from '../providers/http-failure.js';
import {
  type CompanyDataProvider,
  DEFAULT_PROVIDER_TIMEOUT_MS,
  type ProviderFailure,
  type ProviderResponse,
} from '../providers/provider.interface.js';
import { type CacheEntry, CachedProvider } from './cached-provider.js';
import { MemoryStore } from './memory-store.js';
import { RETRY_BASE_DELAY_MS, RetryProvider } from './retry-provider.js';
import { SingleFlightProvider } from './single-flight-provider.js';
import {
  MAX_FORGOTTEN,
  SNAPSHOT_READ_TIMEOUT_MS,
  SNAPSHOT_WRITE_WAIT_MS,
  SnapshotProvider,
} from './snapshot-provider.js';
import type { Snapshot, SnapshotStore } from './snapshot-store.js';

const CODE = '12345678';
const STALE_SEC = 3600;
const START = Date.UTC(2026, 0, 1);
const fetchedAt = new Date(START).toISOString();

const found = (name: string) =>
  ({ status: 'found', fetchedAt, data: { name } }) satisfies ProviderResponse;
const notFound: ProviderResponse = { status: 'not_found', fetchedAt };
const unknown: ProviderResponse = { status: 'unknown', fetchedAt };
const partial: ProviderResponse = {
  ...found('partial'),
  unavailable: ['licenses'],
};
const down = httpFailure(503);
const stale = (name: string, failure: ProviderFailure = down) => ({
  ...found(name),
  stale: { errorClass: failure.errorClass, reason: failure.reason },
});

function fakeStore() {
  const rows = new Map<string, Snapshot>();
  const key = (provider: string, code: string) => `${provider}:${code}`;
  return {
    rows,
    load: jest.fn<SnapshotStore['load']>((provider, code) =>
      Promise.resolve(rows.get(key(provider, code))),
    ),
    save: jest.fn<SnapshotStore['save']>((provider, code, snapshot) => {
      rows.set(key(provider, code), snapshot);
      return Promise.resolve();
    }),
    delete: jest.fn<SnapshotStore['delete']>((provider, code) => {
      rows.delete(key(provider, code));
      return Promise.resolve();
    }),
  };
}

const hang = () => new Promise<never>(() => undefined);

function setup({ timeoutMs }: { timeoutMs?: number } = {}) {
  const store = fakeStore();
  const fetch = jest.fn<CompanyDataProvider['fetch']>();
  const source: CompanyDataProvider = {
    name: 'demo',
    categories: ['name'],
    ttl: { freshSec: 600, staleSec: STALE_SEC },
    role: 'primary',
    timeoutMs,
    fetch,
  };
  const provider = new SnapshotProvider(source, store);
  return { source, store, fetch, provider };
}

/** A source that has answered once with data and then does what `then` says. */
async function withSnapshot(
  then: ProviderResponse,
  options?: { timeoutMs?: number },
) {
  const context = setup(options);
  context.fetch.mockResolvedValueOnce(found('saved')).mockResolvedValue(then);
  await context.provider.fetch(CODE);
  return context;
}

describe('SnapshotProvider', () => {
  let logged: jest.Spied<Logger['error']>;

  beforeEach(() => {
    jest.useFakeTimers({ now: START });
    logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('keeps the description and leaves room to read a snapshot', () => {
    const { provider, source } = setup({ timeoutMs: 30_000 });

    expect(provider).toMatchObject({
      name: source.name,
      categories: source.categories,
      ttl: source.ttl,
      role: source.role,
    });
    expect(provider.timeoutMs).toBeGreaterThan(
      30_000 + SNAPSHOT_READ_TIMEOUT_MS,
    );
  });

  it('passes a live answer through and remembers it', async () => {
    const { provider, fetch, store } = setup();
    fetch.mockResolvedValue(found('live'));

    await expect(provider.fetch(CODE, { refresh: true })).resolves.toEqual(
      found('live'),
    );
    expect(fetch).toHaveBeenCalledWith(
      CODE,
      expect.objectContaining({ refresh: true }),
    );
    expect(store.save).toHaveBeenCalledWith('demo', CODE, {
      data: { name: 'live' },
      fetchedAt,
    });
  });

  it.each([
    ['503', down],
    ['429', httpFailure(429)],
    ['403', httpFailure(403)],
    ['404', httpFailure(404)],
  ])('answers %s with the snapshot, marked stale', async (_, failure) => {
    const { provider } = await withSnapshot(failure);

    await expect(provider.fetch(CODE)).resolves.toEqual(
      stale('saved', failure),
    );
  });

  it('treats a rejection of the provider as bad content', async () => {
    const { provider, fetch } = await withSnapshot(down);
    fetch.mockReset().mockRejectedValue(new Error('bug'));

    await expect(provider.fetch(CODE)).resolves.toEqual({
      ...found('saved'),
      stale: { errorClass: 'bad_content', reason: 'parse' },
    });
  });

  it.each([400, 401, 422])(
    'does not hide %i behind a snapshot, nor drop it',
    async (status) => {
      const { provider, store } = await withSnapshot(httpFailure(status));

      await expect(provider.fetch(CODE)).resolves.toEqual(httpFailure(status));
      expect(store.load).not.toHaveBeenCalled();
      expect(store.rows.size).toBe(1);
    },
  );

  it.each([
    ['unknown', unknown],
    ['a partial answer', partial],
  ])('keeps the snapshot after %s', async (_, response) => {
    const { provider, fetch } = await withSnapshot(response);

    await expect(provider.fetch(CODE)).resolves.toEqual(response);
    fetch.mockResolvedValue(down);
    await expect(provider.fetch(CODE)).resolves.toEqual(stale('saved'));
  });

  it('forgets the company once the source says not_found', async () => {
    const { provider, fetch, store } = await withSnapshot(notFound);

    await expect(provider.fetch(CODE)).resolves.toEqual(notFound);
    expect(store.rows.size).toBe(0);
    fetch.mockResolvedValue(down);
    await expect(provider.fetch(CODE)).resolves.toEqual(down);
  });

  it.each([
    ['serves a snapshot exactly staleSec old', 0, stale('saved')],
    ['does not serve an older one', 1, down],
  ])('%s', async (_, extraMs, expected) => {
    const { provider } = await withSnapshot(down);
    jest.advanceTimersByTime(STALE_SEC * 1000 + extraMs);

    await expect(provider.fetch(CODE)).resolves.toEqual(expected);
  });

  it('returns the failure when there is no snapshot', async () => {
    const { provider, fetch } = setup();
    fetch.mockResolvedValue(down);

    await expect(provider.fetch(CODE)).resolves.toEqual(down);
  });

  it('passes the cancellation of the caller to the source', async () => {
    const { provider, fetch } = setup();
    fetch.mockResolvedValue(down);
    const controller = new AbortController();

    await provider.fetch(CODE, { signal: controller.signal });
    controller.abort();

    expect(fetch.mock.calls[0]![1]?.signal?.aborted).toBe(true);
  });

  describe('when the database misbehaves', () => {
    const dbError = () =>
      Object.assign(new Error('signer@example.com'), { code: 'P1001' });

    it.each(['save', 'delete'] as const)(
      'still gives the live answer when %s fails',
      async (method) => {
        const { provider, fetch, store } = setup();
        const answer = method === 'save' ? found('live') : notFound;
        fetch.mockResolvedValue(answer);
        store[method].mockRejectedValue(dbError());

        await expect(provider.fetch(CODE)).resolves.toEqual(answer);
        await jest.advanceTimersByTimeAsync(0);

        expect(logged).toHaveBeenCalledTimes(1);
        // The message of a database error may quote the data.
        expect(String(logged.mock.calls[0])).toContain('P1001');
        expect(String(logged.mock.calls[0])).not.toContain('example.com');
      },
    );

    it('does not make the live answer wait for the write', async () => {
      const { provider, fetch, store } = setup();
      fetch.mockResolvedValue(found('live'));
      store.save.mockImplementation(hang);

      await expect(provider.fetch(CODE)).resolves.toEqual(found('live'));
    });

    it('returns the failure when the read fails', async () => {
      const { provider, store } = await withSnapshot(down);
      store.load.mockRejectedValue(dbError());

      await expect(provider.fetch(CODE)).resolves.toEqual(down);
      expect(logged).toHaveBeenCalledTimes(1);
    });

    it('stops waiting for a hung read', async () => {
      const { provider, store } = await withSnapshot(down);
      store.load.mockImplementation(hang);
      let response: ProviderResponse | undefined;
      void provider.fetch(CODE).then((r) => (response = r));

      await jest.advanceTimersByTimeAsync(SNAPSHOT_READ_TIMEOUT_MS);

      expect(response).toEqual(down);
      expect(logged).toHaveBeenCalledTimes(1);
      expect(String(logged.mock.calls[0])).toContain('SnapshotReadTimeout');
    });

    it('still reads the snapshot when a write hangs', async () => {
      const { provider, fetch, store } = await withSnapshot(found('newer'));
      store.save.mockImplementation(hang);
      await provider.fetch(CODE);
      fetch.mockResolvedValue(down);
      let response: ProviderResponse | undefined;
      void provider.fetch(CODE).then((r) => (response = r));

      await jest.advanceTimersByTimeAsync(SNAPSHOT_WRITE_WAIT_MS);

      expect(response).toEqual(stale('saved'));
      expect(logged).not.toHaveBeenCalled();
    });

    it('queues only the latest write behind a running one', async () => {
      const { provider, fetch, store } = setup();
      let finish!: () => void;
      store.save.mockImplementationOnce(
        () => new Promise<void>((resolve) => (finish = resolve)),
      );
      for (const name of ['first', 'second', 'third', 'last']) {
        fetch.mockResolvedValueOnce(found(name));
        await provider.fetch(CODE);
      }
      // Nothing may overtake the running write, or it could undo a newer one.
      expect(store.save).toHaveBeenCalledTimes(1);

      finish();
      await jest.advanceTimersByTimeAsync(0);

      expect(store.save).toHaveBeenCalledTimes(2);
      expect(store.rows.get(`demo:${CODE}`)?.data).toEqual({ name: 'last' });
    });
  });

  describe('when a company could not be deleted', () => {
    async function failToDelete() {
      const context = await withSnapshot(notFound);
      context.store.delete.mockRejectedValueOnce(new Error('down'));
      await context.provider.fetch(CODE);
      context.fetch.mockResolvedValue(down);
      return context;
    }

    it('does not serve it, and deletes it again', async () => {
      const { provider, store } = await failToDelete();

      await expect(provider.fetch(CODE)).resolves.toEqual(down);
      await jest.advanceTimersByTimeAsync(0);

      expect(store.delete).toHaveBeenCalledTimes(2);
      expect(store.rows.size).toBe(0);
    });

    it('does not serve it while the delete hangs', async () => {
      const { provider, fetch, store } = await withSnapshot(notFound);
      store.delete.mockImplementation(hang);
      await provider.fetch(CODE);
      fetch.mockResolvedValue(down);
      let response: ProviderResponse | undefined;
      void provider.fetch(CODE).then((r) => (response = r));

      await jest.advanceTimersByTimeAsync(SNAPSHOT_WRITE_WAIT_MS);

      expect(response).toEqual(down);
    });

    /** A promise that settles when the test says so. */
    function gate() {
      let open!: () => void;
      const passed = new Promise<void>((resolve) => (open = resolve));
      return { open, passed };
    }

    it('does not serve a snapshot deleted while it was being read', async () => {
      const { provider, fetch, store } = await withSnapshot(notFound);
      const deletion = gate();
      const reading = gate();
      const remove = store.delete.getMockImplementation()!;
      store.delete.mockImplementationOnce(async (...args) => {
        await deletion.passed;
        await remove(...args);
      });
      const load = store.load.getMockImplementation()!;
      store.load.mockImplementationOnce(async (...args) => {
        // The row as it was when the query ran.
        const row = await load(...args);
        await reading.passed;
        return row;
      });
      await provider.fetch(CODE);
      fetch.mockResolvedValue(down);
      const response = provider.fetch(CODE);
      await jest.advanceTimersByTimeAsync(SNAPSHOT_WRITE_WAIT_MS);

      deletion.open();
      await jest.advanceTimersByTimeAsync(0);
      reading.open();

      await expect(response).resolves.toEqual(down);
    });

    it('is not disturbed by a read that ends after its deadline', async () => {
      const { provider, fetch, store } = await failToDelete();
      const reading = gate();
      const saving = gate();
      const load = store.load.getMockImplementation()!;
      store.load.mockImplementationOnce(async (...args) => {
        await reading.passed;
        return load(...args);
      });
      const abandoned = provider.fetch(CODE);
      await jest.advanceTimersByTimeAsync(SNAPSHOT_READ_TIMEOUT_MS);
      await expect(abandoned).resolves.toEqual(down);
      const save = store.save.getMockImplementation()!;
      store.save.mockImplementationOnce(async (...args) => {
        await saving.passed;
        await save(...args);
      });
      fetch.mockResolvedValueOnce(found('back'));
      await provider.fetch(CODE);

      reading.open();
      await jest.advanceTimersByTimeAsync(0);
      // Gone again, while the previous save is still running.
      fetch.mockResolvedValueOnce(notFound);
      await provider.fetch(CODE);
      await jest.advanceTimersByTimeAsync(0);
      saving.open();
      await jest.advanceTimersByTimeAsync(0);

      expect(store.rows.size).toBe(0);
      await expect(provider.fetch(CODE)).resolves.toEqual(down);
    });

    it('serves the company again once newer data is saved', async () => {
      const { provider, fetch } = await failToDelete();
      fetch.mockResolvedValueOnce(found('back'));
      await provider.fetch(CODE);

      await expect(provider.fetch(CODE)).resolves.toEqual(stale('back'));
    });

    it('remembers a bounded number of them', async () => {
      const { provider, fetch, store } = setup();
      const codes = Array.from({ length: MAX_FORGOTTEN + 1 }, (_, i) =>
        String(10_000_000 + i),
      );
      store.delete.mockRejectedValue(new Error('down'));
      fetch.mockResolvedValue(notFound);
      for (const code of codes) await provider.fetch(code);
      await jest.advanceTimersByTimeAsync(0);
      for (const code of [codes[0]!, codes[1]!]) {
        store.rows.set(`demo:${code}`, { data: { name: 'old' }, fetchedAt });
      }
      fetch.mockResolvedValue(down);

      await expect(provider.fetch(codes[0]!)).resolves.toEqual(stale('old'));
      await expect(provider.fetch(codes[1]!)).resolves.toEqual(down);
    });
  });

  describe('order of writes', () => {
    it('reads only after a write that is still running', async () => {
      const { provider, fetch, store } = setup();
      fetch.mockResolvedValueOnce(found('saved')).mockResolvedValue(down);
      let finish!: () => void;
      const save = store.save.getMockImplementation()!;
      store.save.mockImplementationOnce(async (...args) => {
        await new Promise<void>((resolve) => (finish = resolve));
        await save(...args);
      });
      await provider.fetch(CODE);

      const second = provider.fetch(CODE);
      await jest.advanceTimersByTimeAsync(0);
      finish();

      await expect(second).resolves.toEqual(stale('saved'));
    });

    it.each([
      ['newer data', found('newer'), stale('newer')],
      ['a later not_found', notFound, down],
    ])(
      'is not undone by an older call that finishes after %s',
      async (_, newer, expected) => {
        const { provider, fetch } = setup();
        let answer!: (response: ProviderResponse) => void;
        fetch
          .mockImplementationOnce(
            () => new Promise((resolve) => (answer = resolve)),
          )
          .mockResolvedValueOnce(newer)
          .mockResolvedValue(down);

        const older = provider.fetch(CODE);
        await provider.fetch(CODE);
        answer(found('older'));
        await older;

        await expect(provider.fetch(CODE)).resolves.toEqual(expected);
      },
    );
  });

  describe('in the stack of the application', () => {
    function stack() {
      const { source, store, fetch } = setup();
      // The longest pause between the attempts.
      const retried = new RetryProvider(source, () => 1);
      const provider = new SingleFlightProvider(
        new CachedProvider(
          new SnapshotProvider(retried, store),
          new MemoryStore<CacheEntry>(),
        ),
      );
      return { store, fetch, provider };
    }

    beforeEach(() => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    });

    it('gets the snapshot of a hung source past the outer deadlines', async () => {
      const { provider, fetch, store } = stack();
      store.rows.set(`demo:${CODE}`, { data: { name: 'saved' }, fetchedAt });
      // The worst case: the database answers at the very end of its time.
      const load = store.load.getMockImplementation()!;
      store.load.mockImplementation(async (...args) => {
        await new Promise((resolve) =>
          setTimeout(resolve, SNAPSHOT_READ_TIMEOUT_MS - 1),
        );
        return load(...args);
      });
      fetch.mockImplementation(hang);
      let result: unknown;
      void new CompaniesService([provider], new MetricsService())
        .lookup(CODE)
        .then((r) => (result = r));

      await jest.advanceTimersByTimeAsync(
        2 * DEFAULT_PROVIDER_TIMEOUT_MS +
          RETRY_BASE_DELAY_MS +
          SNAPSHOT_READ_TIMEOUT_MS,
      );

      expect(fetch).toHaveBeenCalledTimes(2);
      expect(result).toMatchObject({
        name: 'saved',
        sources: {
          demo: {
            status: 'found',
            origin: 'stale',
            fetchedAt,
            errorClass: 'transient',
            error: 'timeout',
          },
        },
      });
    });

    it('answers live when the retry succeeds, not from the snapshot', async () => {
      const { provider, fetch, store } = stack();
      store.rows.set(`demo:${CODE}`, { data: { name: 'saved' }, fetchedAt });
      fetch.mockResolvedValueOnce(down).mockResolvedValue(found('live'));

      const response = provider.fetch(CODE);
      await jest.advanceTimersByTimeAsync(RETRY_BASE_DELAY_MS);

      await expect(response).resolves.toEqual(found('live'));
      expect(store.load).not.toHaveBeenCalled();
    });

    it('asks the source again after a stale answer', async () => {
      const { provider, fetch, store } = stack();
      store.rows.set(`demo:${CODE}`, { data: { name: 'saved' }, fetchedAt });
      fetch
        .mockResolvedValueOnce(down)
        .mockResolvedValueOnce(down)
        .mockResolvedValue(found('live'));

      const first = provider.fetch(CODE);
      await jest.advanceTimersByTimeAsync(RETRY_BASE_DELAY_MS);
      await expect(first).resolves.toEqual(stale('saved'));
      await expect(provider.fetch(CODE)).resolves.toEqual(found('live'));
      expect(fetch).toHaveBeenCalledTimes(3);
    });
  });

  // The probes ask past the snapshots, but what they learn about the access
  // counts (D-10, D-30).
  describe('probe', () => {
    const rejected = httpFailure(401);

    async function taken(provider: SnapshotProvider) {
      const prepared = provider.standIn(CODE, down);
      await jest.advanceTimersByTimeAsync(0);
      const answer = prepared.take();
      prepared.done();
      return answer;
    }

    it('withholds snapshots once the source rejects our key, until it lets us in', async () => {
      const { provider, fetch } = await withSnapshot(rejected);

      await expect(provider.probe(CODE)).resolves.toEqual(rejected);
      // Nothing else may answer in its place either.
      await expect(taken(provider)).resolves.toEqual({
        ...down,
        noStandIn: true,
      });

      fetch.mockResolvedValue(found('probed'));
      await provider.probe(CODE);
      await expect(taken(provider)).resolves.toEqual(stale('saved'));
    });

    it('keeps nothing of the answer', async () => {
      const { provider, store, fetch } = setup();
      fetch.mockResolvedValueOnce(found('probed')).mockResolvedValue(notFound);

      await provider.probe(CODE);
      await provider.probe(CODE);
      await jest.advanceTimersByTimeAsync(0);

      expect(store.save).not.toHaveBeenCalled();
      expect(store.delete).not.toHaveBeenCalled();
    });

    // The probe code must not reach the log, and an error may quote it.
    it('leaves a rejection to its caller, logging nothing', async () => {
      const { provider, fetch } = setup();
      fetch.mockRejectedValue(new Error(CODE));

      await expect(provider.probe(CODE)).rejects.toThrow();
      expect(logged).not.toHaveBeenCalled();
    });
  });
});
