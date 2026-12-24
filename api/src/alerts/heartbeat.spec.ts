import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { Heartbeat, HEARTBEAT_INTERVAL_MS } from './heartbeat.js';

const URL_WITH_KEY = 'https://monitor.example/ping/secret-key';

describe('Heartbeat', () => {
  const database = {
    lastOperationFailed: false,
    ping: jest.fn<() => Promise<void>>(),
  };
  const sender = { alive: jest.fn(() => true), wake: jest.fn() };
  let fetch: jest.Spied<typeof globalThis.fetch>;
  let warn: jest.Spied<Logger['warn']>;
  let log: jest.Spied<Logger['log']>;
  let heartbeat: Heartbeat;

  const beat = (times = 1) =>
    jest.advanceTimersByTimeAsync(times * HEARTBEAT_INTERVAL_MS);

  function start(url: string | undefined = URL_WITH_KEY) {
    heartbeat = new Heartbeat(url, database, sender);
    heartbeat.onApplicationBootstrap();
  }

  beforeEach(() => {
    jest.useFakeTimers();
    database.lastOperationFailed = false;
    database.ping.mockReset();
    database.ping.mockRejectedValue(new Error('unreachable'));
    sender.alive.mockReturnValue(true);
    sender.wake.mockClear();
    fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.resolve(new Response('ok')));
    warn = jest.spyOn(Logger.prototype, 'warn').mockReturnValue();
    log = jest.spyOn(Logger.prototype, 'log').mockReturnValue();
  });
  afterEach(() => {
    heartbeat.onModuleDestroy();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('calls the address once a minute, following no redirect', async () => {
    start();

    await jest.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS - 1);
    expect(fetch).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    await beat();

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenLastCalledWith(URL_WITH_KEY, {
      redirect: 'manual',
      signal: expect.any(AbortSignal),
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it('gives up on a call after 5 s', async () => {
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    start();

    await beat();

    expect(timeout).toHaveBeenCalledWith(5000);
  });

  /** As the real one: a query which works clears the mark. */
  const answering = () => {
    database.lastOperationFailed = false;
    return Promise.resolve();
  };

  it('does not ask a database whose last operation worked (D-19)', async () => {
    start();

    await beat(3);

    expect(database.ping).not.toHaveBeenCalled();
  });

  it('is silent while the database does not answer, asking at each beat', async () => {
    start();
    database.lastOperationFailed = true;

    await beat(3);

    expect(fetch).not.toHaveBeenCalled();
    expect(database.ping).toHaveBeenCalledTimes(3);
    // Once for an outage.
    expect(warn.mock.calls).toEqual([
      ['Heartbeat stopped: the last database operation failed'],
    ]);
    expect(sender.wake).not.toHaveBeenCalled();
  });

  it('resumes without any traffic once the database answers', async () => {
    start();
    database.lastOperationFailed = true;
    await beat();

    database.ping.mockImplementation(answering);
    await beat(2);

    expect(fetch).toHaveBeenCalledTimes(2);
    // The mark is gone, so the database is asked no more.
    expect(database.ping).toHaveBeenCalledTimes(2);
    expect(log.mock.calls).toEqual([['Heartbeat resumed']]);
  });

  it('is silent while the sender is not alive, and makes it try again', async () => {
    start();
    sender.alive.mockReturnValue(false);

    await beat();

    expect(fetch).not.toHaveBeenCalled();
    expect(sender.wake).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls).toEqual([
      ['Heartbeat stopped: the alert sender is not working'],
    ]);
  });

  it.each([
    ['HTTP 500', () => Promise.resolve(new Response('', { status: 500 }))],
    [
      'ECONNREFUSED',
      () =>
        Promise.reject(
          new TypeError(URL_WITH_KEY, { cause: { code: 'ECONNREFUSED' } }),
        ),
    ],
    [
      'TimeoutError',
      () =>
        Promise.reject(Object.assign(new Error(), { name: 'TimeoutError' })),
    ],
  ])('logs %s once, without the address', async (reason, answer) => {
    fetch.mockImplementation(answer);
    start();

    await beat(3);

    expect(fetch).toHaveBeenCalledTimes(3);
    expect(warn.mock.calls).toEqual([[`Heartbeat stopped: ${reason}`]]);
  });

  it('does nothing without an address', async () => {
    heartbeat = new Heartbeat(undefined, database, sender);
    heartbeat.onApplicationBootstrap();

    expect(jest.getTimerCount()).toBe(0);
    await beat();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('leaves no timer behind on shutdown', () => {
    start();

    heartbeat.onModuleDestroy();

    expect(jest.getTimerCount()).toBe(0);
  });
});
