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
} as const;

function setup() {
  const upsert = jest.fn(() => Promise.resolve('upsert'));
  const create = jest.fn(() => Promise.resolve('create'));
  const $transaction = jest.fn((queries: unknown[], _options: object) =>
    Promise.resolve(queries),
  );
  const store = new PrismaSourceStateStore({
    sourceStatus: { upsert },
    sourceTransition: { create },
    $transaction,
  } as unknown as PrismaService);
  return { store, upsert, create, $transaction };
}

describe('PrismaSourceStateStore', () => {
  it('writes a transition and the state in one transaction, waiting for a waking database', async () => {
    const { store, $transaction } = setup();

    await store.save(current, {
      from: 'healthy',
      to: 'down',
      errorClass: 'transient',
      reason: 'http',
      failures: 5,
      at: new Date(),
      lastSuccessAt: null,
    });

    expect($transaction.mock.calls).toEqual([
      [
        [expect.any(Promise), expect.any(Promise)],
        { maxWait: QUERY_TIMEOUT_MS },
      ],
    ]);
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
        },
      }),
    );
  });

  it('writes the state alone without a transaction', async () => {
    const { store, upsert, create, $transaction } = setup();

    await store.save(current);

    expect(upsert).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
    expect($transaction).not.toHaveBeenCalled();
  });
});
