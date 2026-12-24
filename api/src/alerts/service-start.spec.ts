import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service.js';
import { ServiceStart } from './service-start.js';

const at = new Date('2026-01-01T12:00:00.000Z');

function setup(create: () => Promise<unknown>) {
  const mock = jest.fn(create);
  const service = new ServiceStart(
    { outboxEvent: { create: mock } } as unknown as PrismaService,
    () => at,
  );
  return { service, create: mock };
}

describe('ServiceStart', () => {
  afterEach(() => jest.restoreAllMocks());

  it('puts the start of the service in the outbox', async () => {
    const { service, create } = setup(() => Promise.resolve());

    service.onApplicationBootstrap();
    await service.onApplicationShutdown();

    expect(create.mock.calls).toEqual([
      [
        {
          data: expect.objectContaining({
            type: 'service.started',
            occurredAt: at,
          }) as object,
        },
      ],
    ]);
  });

  it('wakes the sender once the event is written', async () => {
    const wake = jest.fn();
    const service = new ServiceStart(
      {
        outboxEvent: { create: () => Promise.resolve() },
      } as unknown as PrismaService,
      () => at,
      wake,
    );

    service.onApplicationBootstrap();
    expect(wake).not.toHaveBeenCalled();
    await service.onApplicationShutdown();

    expect(wake).toHaveBeenCalledTimes(1);
  });

  it('does not hold up the start, and waits for the write on shutdown', async () => {
    let release!: () => void;
    const { service } = setup(
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    let stopped = false;

    service.onApplicationBootstrap();
    const shutdown = service
      .onApplicationShutdown()
      .then(() => (stopped = true));
    await Promise.resolve();
    expect(stopped).toBe(false);

    release();
    await shutdown;
    expect(stopped).toBe(true);
  });

  it('only logs a failed write, without the message', async () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});
    const { service } = setup(() =>
      Promise.reject(
        Object.assign(new Error('secret of the database'), { code: 'P1001' }),
      ),
    );

    service.onApplicationBootstrap();
    await service.onApplicationShutdown();

    expect(error.mock.calls).toEqual([
      ['Could not record the start of the service: P1001'],
    ]);
  });
});
