import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { httpFailure } from '../providers/http-failure.js';
import type { ProviderResponse } from '../providers/provider.interface.js';
import type { SourceStateStore } from './source-state-store.js';
import {
  LAST_SUCCESS_WRITE_MS,
  SourceStateService,
  STATE_LOAD_TIMEOUT_MS,
} from './source-state.service.js';

const found: ProviderResponse = {
  status: 'found',
  fetchedAt: '2026-01-01T00:00:00.000Z',
  data: {},
};
const forbidden = httpFailure(403);
const START = Date.UTC(2026, 0, 1);
const QUIET_MS = 300_000;

const settle = () => jest.advanceTimersByTimeAsync(0);

function setup() {
  let time = START;
  const store = {
    load: jest.fn<SourceStateStore['load']>().mockResolvedValue([]),
    save: jest.fn<SourceStateStore['save']>().mockResolvedValue(undefined),
  };
  const service = new SourceStateService(
    store,
    { recoverySuccesses: 3, recoveryQuietMs: QUIET_MS, degradedPartials: 3 },
    () => new Date(time),
  );
  service.register('demo');
  return {
    store,
    service,
    pass: (ms: number) => (time += ms),
    call: (response: ProviderResponse) =>
      service.onCall('demo', response, true),
  };
}

describe('SourceStateService', () => {
  let warn: jest.Spied<Logger['warn']>;
  let error: jest.Spied<Logger['error']>;

  beforeEach(() => {
    jest.useFakeTimers();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('stores a change of state with its history and warns once', async () => {
    const { service, store, call, pass } = setup();

    call(forbidden);
    pass(1000);
    call(forbidden);
    await settle();

    expect(service.state('demo')).toBe('auth_failed');
    expect(store.save.mock.calls).toEqual([
      [
        {
          source: 'demo',
          state: 'auth_failed',
          lastSuccessAt: null,
          lastFailureAt: new Date(START),
        },
        {
          from: 'healthy',
          to: 'auth_failed',
          errorClass: 'blocked',
          reason: 'auth',
          failures: 1,
          at: new Date(START),
          lastSuccessAt: null,
        },
      ],
      // The later failure changes no state, only the time of the last one.
      [
        {
          source: 'demo',
          state: 'auth_failed',
          lastSuccessAt: null,
          lastFailureAt: new Date(START + 1000),
        },
        undefined,
      ],
    ]);
    expect(warn.mock.calls).toEqual([
      [
        'Source "demo" went from healthy to auth_failed after blocked/auth, 1 in a row',
      ],
    ]);
  });

  it('keeps the time of the last success, writing it at most once a minute', async () => {
    const { store, call, pass } = setup();

    call(found);
    pass(LAST_SUCCESS_WRITE_MS - 1);
    call(found);
    await settle();
    expect(store.save.mock.calls).toEqual([
      [
        {
          source: 'demo',
          state: 'healthy',
          lastSuccessAt: new Date(START),
          lastFailureAt: null,
        },
      ],
    ]);

    pass(1);
    call(found);
    await settle();
    expect(store.save).toHaveBeenCalledTimes(2);
  });

  it('writes one at a time, in order, without holding up the call', async () => {
    const { store, call, pass } = setup();
    let release!: () => void;
    store.save.mockImplementationOnce(
      () => new Promise<void>((resolve) => (release = resolve)),
    );

    call(forbidden);
    pass(QUIET_MS);
    for (let i = 0; i < 3; i += 1) call(found);
    await settle();
    expect(store.save).toHaveBeenCalledTimes(1);

    release();
    await settle();
    expect(store.save.mock.calls.map(([row]) => row.state)).toEqual([
      'auth_failed',
      // The first success, then the recovery.
      'auth_failed',
      'healthy',
    ]);
  });

  it('waits on shutdown for the writes, those queued meanwhile included', async () => {
    const { service, store, call, pass } = setup();
    const releases: (() => void)[] = [];
    store.save.mockImplementation(
      () => new Promise<void>((resolve) => releases.push(resolve)),
    );
    service.onOpen('demo', httpFailure(503));
    await settle();
    let stopped = false;

    void service.onApplicationShutdown().then(() => (stopped = true));
    pass(1000);
    call(forbidden);
    releases[0]!();
    await settle();
    expect(stopped).toBe(false);

    releases[1]!();
    await settle();
    expect(stopped).toBe(true);
    expect(store.save).toHaveBeenCalledTimes(2);
  });

  it('writes on shutdown the time of the last success that was held back', async () => {
    const { service, store, call, pass } = setup();
    call(found);
    await settle();
    pass(1000);
    call(found);

    await service.onApplicationShutdown();

    expect(store.save).toHaveBeenCalledTimes(2);
    expect(store.save).toHaveBeenLastCalledWith(
      expect.objectContaining({ lastSuccessAt: new Date(START + 1000) }),
      undefined,
    );
  });

  it('writes nothing on shutdown that the store already has', async () => {
    const { service, store } = setup();
    store.load.mockResolvedValue([
      {
        source: 'demo',
        state: 'down',
        lastSuccessAt: new Date(START),
        lastFailureAt: null,
      },
    ]);
    await service.onModuleInit();

    await service.onApplicationShutdown();

    expect(store.save).not.toHaveBeenCalled();
  });

  it('keeps the state when a write fails, and logs it without the message', async () => {
    const { service, store, call, pass } = setup();
    store.save.mockRejectedValueOnce(
      Object.assign(new Error('secret of the database'), { code: 'P1001' }),
    );

    call(forbidden);
    await settle();

    expect(service.state('demo')).toBe('auth_failed');
    expect(error.mock.calls).toEqual([
      ['Source state write failed for "demo": P1001'],
    ]);
    pass(QUIET_MS);
    for (let i = 0; i < 3; i += 1) call(found);
    await settle();
    expect(store.save).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'healthy' }),
      expect.objectContaining({ from: 'auth_failed' }),
    );
  });

  it('takes up the stored state after a restart, so the recovery is seen', async () => {
    const { service, store, call } = setup();
    const lastSuccessAt = new Date(START - 3600_000);
    store.load.mockResolvedValue([
      { source: 'demo', state: 'down', lastSuccessAt, lastFailureAt: null },
    ]);

    await service.onModuleInit();
    expect(store.load).toHaveBeenCalledWith(['demo']);
    expect(service.state('demo')).toBe('down');

    for (let i = 0; i < 3; i += 1) call(found);
    await settle();
    expect(store.save).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'healthy' }),
      expect.objectContaining({ from: 'down', to: 'healthy' }),
    );
  });

  it('stores the time of a later failure and waits it out after a restart', async () => {
    const first = setup();
    first.call(forbidden);
    first.pass(1000);
    first.call(forbidden);
    await settle();
    const [row] = first.store.save.mock.calls.at(-1)!;
    expect(row.lastFailureAt).toEqual(new Date(START + 1000));

    const { service, store, call, pass } = setup();
    store.load.mockResolvedValue([row]);
    await service.onModuleInit();
    pass(1000 + QUIET_MS - 1);
    for (let i = 0; i < 3; i += 1) call(found);
    expect(service.state('demo')).toBe('auth_failed');

    pass(1);
    call(found);
    expect(service.state('demo')).toBe('healthy');
  });

  it('keeps one write waiting for failures that come faster than the store', async () => {
    const { store, call, pass } = setup();
    let release!: () => void;
    store.save.mockImplementationOnce(
      () => new Promise<void>((resolve) => (release = resolve)),
    );

    call(forbidden);
    // The first write is now on its way.
    await settle();
    for (let i = 1; i < 10; i += 1) {
      pass(1000);
      call(forbidden);
    }
    release();
    await settle();

    expect(store.save).toHaveBeenCalledTimes(2);
    expect(store.save).toHaveBeenLastCalledWith(
      expect.objectContaining({ lastFailureAt: new Date(START + 9000) }),
      undefined,
    );
  });

  describe('after a failed read at the start', () => {
    const stored = (state: 'down' | 'degraded' | 'healthy') => ({
      source: 'demo',
      state,
      lastSuccessAt: new Date(START - 1000),
      lastFailureAt: new Date(START - 1000),
    });

    async function unread(state: 'down' | 'degraded' | 'healthy') {
      const context = setup();
      context.store.load.mockRejectedValueOnce(new TypeError('asleep'));
      await context.service.onModuleInit();
      context.store.load.mockResolvedValue([stored(state)]);
      return context;
    }

    it('reads again before a write and keeps a worse stored state', async () => {
      const { service, store, call } = await unread('down');

      call(found);
      await settle();

      expect(service.state('demo')).toBe('down');
      expect(store.save.mock.calls).toEqual([
        [
          {
            source: 'demo',
            state: 'down',
            lastSuccessAt: new Date(START),
            lastFailureAt: new Date(START - 1000),
          },
          undefined,
        ],
      ]);
    });

    it('writes no state over the stored one while it cannot be read', async () => {
      const { store, call, pass } = await unread('down');
      store.load.mockRejectedValue(new TypeError('asleep'));

      call(found);
      pass(LAST_SUCCESS_WRITE_MS);
      call(found);
      await settle();

      expect(store.save).not.toHaveBeenCalled();
    });

    it('records its own change even then', async () => {
      const { store, call } = await unread('down');
      store.load.mockRejectedValue(new TypeError('asleep'));

      call(forbidden);
      await settle();

      expect(store.save.mock.calls).toEqual([
        [
          expect.objectContaining({ state: 'auth_failed' }),
          expect.objectContaining({ from: 'healthy', to: 'auth_failed' }),
        ],
      ]);
    });

    it('does not record a change the stored state already has', async () => {
      const { service, store } = await unread('down');

      service.onOpen('demo', httpFailure(503));
      await settle();

      expect(store.save.mock.calls).toEqual([
        [expect.objectContaining({ state: 'down' }), undefined],
      ]);
    });

    it('keeps the stored times in a change seen before the read', async () => {
      const { store, call } = await unread('healthy');
      const before = new Date(START - 1000);

      call(forbidden);
      await settle();

      expect(store.save.mock.calls).toEqual([
        [
          {
            source: 'demo',
            state: 'auth_failed',
            lastSuccessAt: before,
            lastFailureAt: new Date(START),
          },
          expect.objectContaining({ from: 'healthy', lastSuccessAt: before }),
        ],
      ]);
    });

    it('keeps the stored time of a failure in a write of a success', async () => {
      const { store, call } = await unread('healthy');

      call(found);
      await settle();

      expect(store.save.mock.calls).toEqual([
        [
          {
            source: 'demo',
            state: 'healthy',
            lastSuccessAt: new Date(START),
            lastFailureAt: new Date(START - 1000),
          },
          undefined,
        ],
      ]);
    });

    it('records a further change from the stored state', async () => {
      const { service, store, call } = await unread('degraded');

      service.onOpen('demo', httpFailure(503));
      call(forbidden);
      await settle();

      expect(
        store.save.mock.calls.map(([row, change]) => [
          row.state,
          change?.from,
          change?.to,
        ]),
      ).toEqual([
        ['down', 'degraded', 'down'],
        ['auth_failed', 'down', 'auth_failed'],
      ]);
      expect(service.state('demo')).toBe('auth_failed');
    });
  });

  it.each([
    ['fails', () => Promise.reject(new TypeError('no table'))],
    ['hangs', () => new Promise<never>(() => undefined)],
  ])('starts healthy when the read %s', async (_, load) => {
    const { service, store } = setup();
    store.load.mockImplementation(load);
    let started = false;

    void service.onModuleInit().then(() => (started = true));
    await jest.advanceTimersByTimeAsync(STATE_LOAD_TIMEOUT_MS);

    expect(started).toBe(true);
    expect(service.state('demo')).toBe('healthy');
    expect(error).toHaveBeenCalledTimes(1);
  });
});
