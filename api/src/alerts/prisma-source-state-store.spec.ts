import { jest } from '@jest/globals';
import {
  type PrismaService,
  QUERY_TIMEOUT_MS,
} from '../prisma/prisma.service.js';
import { PrismaSourceStateStore } from './prisma-source-state-store.js';

const current = {
  source: 'demo',
  state: 'down',
  lastSuccessAt: null,
  lastFailureAt: null,
  unhealthySince: null,
} as const;

function setup() {
  const upsert = jest.fn(() => Promise.resolve('upsert'));
  const create = jest.fn((_args: { data: object }) =>
    Promise.resolve('create'),
  );
  const find = jest.fn(() => Promise.resolve<object | null>(null));
  const event = jest.fn((_args: { data: object }) => Promise.resolve('event'));
  const $transaction = jest.fn((queries: unknown[], _options: object) =>
    Promise.resolve(queries),
  );
  const wake = jest.fn();
  const store = new PrismaSourceStateStore(
    {
      sourceStatus: { upsert },
      sourceTransition: { create, findUnique: find },
      outboxEvent: { create: event },
      $transaction,
    } as unknown as PrismaService,
    wake,
  );
  return { store, upsert, create, event, find, $transaction, wake };
}

const transition = {
  id: 'event-1',
  from: 'healthy',
  to: 'down',
  errorClass: 'transient',
  reason: 'http',
  failures: 5,
  at: new Date(),
  lastSuccessAt: null,
  unhealthySince: new Date(),
} as const;

describe('PrismaSourceStateStore', () => {
  it('writes the state, the transition and its event in one transaction, waiting for a waking database', async () => {
    const { store, create, event, $transaction } = setup();

    await store.save(current, transition);

    expect($transaction.mock.calls).toEqual([
      [
        [expect.any(Promise), expect.any(Promise), expect.any(Promise)],
        { maxWait: QUERY_TIMEOUT_MS },
      ],
    ]);
    expect(event.mock.calls[0]![0].data).toMatchObject({
      id: 'event-1',
      type: 'source.down',
      source: 'demo',
    });
    expect(create.mock.calls[0]).toHaveProperty('0.data.id', 'event-1');
    // Not a column of the history.
    expect(create.mock.calls[0]).not.toHaveProperty('0.data.unhealthySince');
  });

  it('wakes the sender once an event is written, and only then', async () => {
    const { store, $transaction, wake } = setup();

    await store.save(current);
    $transaction.mockRejectedValueOnce(new Error('asleep'));
    await expect(store.save(current, transition)).rejects.toThrow('asleep');
    expect(wake).not.toHaveBeenCalled();
    await store.save(current, transition);

    expect(wake).toHaveBeenCalledTimes(1);
  });

  const duplicate = Object.assign(new Error(), { code: 'P2002' });

  it('takes a change that is already stored as written', async () => {
    const { store, find, $transaction } = setup();
    $transaction.mockRejectedValue(duplicate);
    find.mockResolvedValue({ id: 'event-1' });

    await store.save(current, transition);

    expect(find).toHaveBeenCalledWith({ where: { id: 'event-1' } });
  });

  it.each([
    ['another row in the way', duplicate],
    ['another error', new Error('asleep')],
  ])('fails on %s', async (_, failure) => {
    const { store, $transaction } = setup();
    $transaction.mockRejectedValue(failure);

    await expect(store.save(current, transition)).rejects.toBe(failure);
  });

  it('does not erase a stored time which it does not know', async () => {
    const { store, upsert } = setup();

    await store.save(current);

    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: {
          state: 'DOWN',
          lastSuccessAt: undefined,
          lastFailureAt: undefined,
          unhealthySince: undefined,
        },
      }),
    );
  });

  it('forgets the start of the trouble of a healthy source', async () => {
    const { store, upsert } = setup();

    await store.save({ ...current, state: 'healthy' });

    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ unhealthySince: null }) as object,
      }),
    );
  });

  it('writes the state alone without a transaction or an event', async () => {
    const { store, upsert, create, event, $transaction } = setup();

    await store.save(current);

    expect(upsert).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
    expect(event).not.toHaveBeenCalled();
    expect($transaction).not.toHaveBeenCalled();
  });
});
