import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import type {
  CompanyDataProvider,
  ProviderResponse,
} from './provider.interface.js';
import {
  ContentCheck,
  FIRST_PROBE_DELAY_MS,
  type ProbedSource,
  Probes,
} from './probes.js';

const CODE = '12345678';
const at = '2026-01-01T00:00:00.000Z';
const bad: ProviderResponse = {
  status: 'failed',
  errorClass: 'bad_content',
  reason: 'parse',
};

function source(
  fetch: CompanyDataProvider['fetch'],
  name = 'demo',
): CompanyDataProvider {
  return {
    name,
    categories: ['name', 'certificates'],
    ttl: { freshSec: 60, staleSec: 60 },
    role: 'primary',
    timeoutMs: 1000,
    concurrency: 2,
    fetch,
  };
}

const answering = (response: ProviderResponse) =>
  new ContentCheck(
    source(() => Promise.resolve(response)),
    CODE,
  );

describe('ContentCheck', () => {
  it.each<[string, ProviderResponse]>([
    ['not_found', { status: 'not_found', fetchedAt: at }],
    ['no data', { status: 'found', fetchedAt: at, data: {} }],
    [
      'empty data',
      { status: 'found', fetchedAt: at, data: { certificates: [], name: '' } },
    ],
  ])('takes %s on the probe code for bad content', async (_, response) => {
    await expect(answering(response).fetch(CODE)).resolves.toEqual(bad);
  });

  it.each<[string, ProviderResponse]>([
    ['data', { status: 'found', fetchedAt: at, data: { name: 'Demo' } }],
    [
      'a partial answer',
      {
        status: 'found',
        fetchedAt: at,
        data: {},
        unavailable: ['certificates'],
      },
    ],
    ['unknown', { status: 'unknown', fetchedAt: at }],
    ['a failure', { status: 'failed', errorClass: 'blocked', reason: 'auth' }],
  ])('leaves %s as it is', async (_, response) => {
    await expect(answering(response).fetch(CODE)).resolves.toBe(response);
  });

  it('says nothing about any other code', async () => {
    const response: ProviderResponse = { status: 'not_found', fetchedAt: at };

    await expect(answering(response).fetch('87654321')).resolves.toBe(response);
  });

  it('keeps what the source says about itself', () => {
    const provider = source(() => Promise.resolve(bad));

    expect(new ContentCheck(provider, CODE)).toMatchObject({
      name: provider.name,
      categories: provider.categories,
      ttl: provider.ttl,
      role: provider.role,
      timeoutMs: 1000,
      concurrency: 2,
    });
  });
});

describe('Probes', () => {
  const INTERVAL = 60 * 60_000;

  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const fetcher = () =>
    jest.fn<ProbedSource['probe']>(() => Promise.resolve(bad));
  const probed = (
    probe: ProbedSource['probe'],
    name = 'demo',
  ): ProbedSource => ({ name, probe });

  function start(sources: ProbedSource[], code: string | undefined = CODE) {
    const probes = new Probes(code, INTERVAL);
    for (const added of sources) probes.add(added);
    probes.onApplicationBootstrap();
    return probes;
  }

  it('asks every source soon after the start, then at every interval', async () => {
    const first = fetcher();
    const second = fetcher();
    const probes = start([probed(first), probed(second, 'other')]);

    await jest.advanceTimersByTimeAsync(FIRST_PROBE_DELAY_MS);
    expect(first.mock.calls).toEqual([[CODE]]);
    expect(second.mock.calls).toEqual([[CODE]]);
    await jest.advanceTimersByTimeAsync(INTERVAL);
    expect(first).toHaveBeenCalledTimes(2);

    probes.onModuleDestroy();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('sets no timer without a code', () => {
    new Probes(undefined, INTERVAL).onApplicationBootstrap();

    expect(jest.getTimerCount()).toBe(0);
  });

  it('logs a source which rejects without the text, which may hold the code', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockReturnValue();
    const probes = start([
      probed(() => Promise.reject(new TypeError(`no company ${CODE}`))),
    ]);

    await jest.advanceTimersByTimeAsync(FIRST_PROBE_DELAY_MS);

    expect(error.mock.calls).toEqual([['Probe of "demo" failed: TypeError']]);
    probes.onModuleDestroy();
  });
});
