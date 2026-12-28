import { jest } from '@jest/globals';
import { setImmediate as tick } from 'node:timers/promises';
import { Logger } from '@nestjs/common';
import { COMPANY_SHUTDOWN_MS, CompanyRecorder } from './company-recorder.js';
import type { CompanyRecord, CompanyStore } from './company-store.js';

const record = (name: string): CompanyRecord => ({
  code: '12345678',
  source: 'mock',
  fetchedAt: '2026-01-01T00:00:00.000Z',
  data: { name },
});

/** A store whose writes end when the test says so. */
function slowStore() {
  const saved: (string | undefined)[] = [];
  const pending: { resolve(): void; reject(error: Error): void }[] = [];
  const store: CompanyStore = {
    save: ({ data }) => {
      saved.push(data.name);
      return new Promise((resolve, reject) => {
        pending.push({ resolve: () => resolve(), reject });
      });
    },
  };
  const finish = async (error?: Error) => {
    const write = pending.shift()!;
    if (error) write.reject(error);
    else write.resolve();
    await tick();
  };
  return { store, saved, finish };
}

describe('CompanyRecorder', () => {
  let errors: jest.Spied<Logger['error']>;

  beforeEach(() => {
    errors = jest.spyOn(Logger.prototype, 'error').mockReturnValue();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('writes behind the caller, one record at a time', async () => {
    const { store, saved, finish } = slowStore();
    const recorder = new CompanyRecorder(store);

    recorder.record(record('a'));
    recorder.record(record('b'));
    expect(saved).toEqual([]);
    await tick();
    expect(saved).toEqual(['a']);
    await finish();
    expect(saved).toEqual(['a', 'b']);
  });

  it('queues an answer shared by several requests once', async () => {
    const { store, saved, finish } = slowStore();
    const recorder = new CompanyRecorder(store);

    recorder.record(record('a'));
    await tick();
    recorder.record(record('b'));
    recorder.record(record('b'));
    await finish();
    await finish();

    expect(saved).toEqual(['a', 'b']);
  });

  it('drops what a full queue cannot take, and says so once', async () => {
    const { store, saved, finish } = slowStore();
    const recorder = new CompanyRecorder(store, { limit: 2 });

    recorder.record(record('a'));
    await tick();
    for (const name of ['b', 'c', 'd', 'e']) recorder.record(record(name));
    for (let i = 0; i < 3; i += 1) await finish();

    expect(saved).toEqual(['a', 'b', 'c']);
    expect(errors.mock.calls).toEqual([
      ['Company writes dropped: the queue is full'],
    ]);
  });

  // A request which waited for a slow source records its older answer later.
  it('drops an answer older than one already queued for its source', async () => {
    const { store, saved, finish } = slowStore();
    const recorder = new CompanyRecorder(store);
    const at = (name: string, day: number, changes = {}) => ({
      ...record(name),
      fetchedAt: `2026-01-0${day}T00:00:00.000Z`,
      ...changes,
    });

    recorder.record(at('new', 2));
    recorder.record(at('old', 1));
    recorder.record(at('same moment', 2));
    recorder.record(at('other source', 1, { source: 'b' }));
    recorder.record(at('other company', 1, { code: '87654321' }));
    await tick();
    for (let i = 0; i < 4; i += 1) await finish();

    expect(saved).toEqual([
      'new',
      'same moment',
      'other source',
      'other company',
    ]);
  });

  it('remembers the times of a bounded number of companies', async () => {
    const { store, saved, finish } = slowStore();
    const recorder = new CompanyRecorder(store, { maxTimes: 1 });
    const older = { ...record('old'), fetchedAt: '2025-01-01T00:00:00.000Z' };

    recorder.record(record('a'));
    recorder.record({ ...record('b'), code: '87654321' });
    recorder.record(older);
    await tick();
    for (let i = 0; i < 3; i += 1) await finish();

    expect(saved).toEqual(['a', 'b', 'old']);
  });

  it('logs only the source and the code of a failed write and goes on', async () => {
    const { store, saved, finish } = slowStore();
    const recorder = new CompanyRecorder(store);
    recorder.record(record('a'));
    recorder.record(record('b'));
    await tick();

    await finish(Object.assign(new Error('secret data'), { code: 'P1001' }));

    expect(errors.mock.calls).toEqual([
      ['Company write failed for "mock": P1001'],
    ]);
    expect(saved).toEqual(['a', 'b']);
  });

  it('finishes the queued writes on shutdown', async () => {
    const { store, saved, finish } = slowStore();
    const recorder = new CompanyRecorder(store);
    recorder.record(record('a'));
    recorder.record(record('b'));
    let stopped = false;
    const stopping = recorder.onApplicationShutdown().then(() => {
      stopped = true;
    });
    await tick();
    await finish();
    expect(stopped).toBe(false);

    await finish();
    await stopping;

    expect(saved).toEqual(['a', 'b']);
  });

  // A hung database must not hold back the shutdown of everything else.
  it('gives up the queue at the deadline of the shutdown', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const { store, saved, finish } = slowStore();
    const recorder = new CompanyRecorder(store, { shutdownMs: 3000 });
    for (const name of ['a', 'b', 'c']) recorder.record(record(name));
    await tick();
    let stopped = false;
    void recorder.onApplicationShutdown().then(() => {
      stopped = true;
    });

    await jest.advanceTimersByTimeAsync(2999);
    expect(stopped).toBe(false);
    await jest.advanceTimersByTimeAsync(1);

    expect(stopped).toBe(true);
    expect(errors.mock.calls).toEqual([
      ['Company writes not stored on shutdown: 3'],
    ]);
    // The write under way may still end; no other one starts.
    await finish();
    expect(saved).toEqual(['a']);
  });

  it('goes on after a failed write during the shutdown', async () => {
    const { store, saved, finish } = slowStore();
    const recorder = new CompanyRecorder(store);
    recorder.record(record('a'));
    recorder.record(record('b'));
    await tick();
    const stopping = recorder.onApplicationShutdown();

    await finish(new Error());
    await finish();
    await stopping;

    expect(saved).toEqual(['a', 'b']);
  });

  it('has room at once while at most half of the queue is taken', async () => {
    const { store } = slowStore();
    const recorder = new CompanyRecorder(store, { limit: 4 });
    let free = false;

    recorder.record(record('a'));
    recorder.record(record('b'));
    void recorder.room().then(() => (free = true));
    await Promise.resolve();

    expect(free).toBe(true);
  });

  it('makes a caller wait until the queue is half empty', async () => {
    const { store, finish } = slowStore();
    const recorder = new CompanyRecorder(store, { limit: 4 });
    let free = false;
    for (const name of ['a', 'b', 'c', 'd']) recorder.record(record(name));
    void recorder.room().then(() => (free = true));

    // `a` is being written, three wait.
    await tick();
    expect(free).toBe(false);
    await finish();

    expect(free).toBe(true);
  });

  it('lets the callers go when a shutdown gives up the queue', async () => {
    jest.useFakeTimers();
    const { store } = slowStore();
    const recorder = new CompanyRecorder(store, { limit: 2 });
    recorder.record(record('a'));
    recorder.record(record('b'));
    let free = false;
    void recorder.room().then(() => (free = true));

    const closed = recorder.onApplicationShutdown();
    await jest.advanceTimersByTimeAsync(COMPANY_SHUTDOWN_MS);
    await closed;

    expect(free).toBe(true);
  });
});
