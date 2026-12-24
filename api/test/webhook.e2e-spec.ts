import { jest } from '@jest/globals';
import { createHmac } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaOutboxStore } from '../src/alerts/prisma-outbox-store.js';
import { OutboxSender, type Send } from '../src/alerts/outbox-sender.js';
import { postWebhook } from '../src/alerts/webhook.js';
import type { Env } from '../src/config/env.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startReceiver } from './receiver.js';
import { createTemporaryDatabase } from './temporary-database.js';

const SECRET = 'not-a-real-secret-of-the-test';
const HOUR = 3_600_000;

describe('Webhook delivery from the database (e2e)', () => {
  let database: Awaited<ReturnType<typeof createTemporaryDatabase>>;
  let receiver: Awaited<ReturnType<typeof startReceiver>>;
  let prisma: PrismaService;
  let send: Send;
  const senders: OutboxSender[] = [];

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockReturnValue();
    database = await createTemporaryDatabase();
    prisma = new PrismaService({
      get: () => database.url,
    } as unknown as ConfigService<Env, true>);
    await prisma.$connect();
  }, 30_000);

  beforeEach(async () => {
    receiver = await startReceiver();
    send = (event, at) =>
      postWebhook({ url: receiver.url, secret: SECRET }, event, at);
    await prisma.outboxEvent.deleteMany();
    await prisma.sourceStatus.deleteMany();
  });

  afterEach(async () => {
    await Promise.all(senders.splice(0).map((s) => s.onApplicationShutdown()));
    await receiver.close();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await database?.drop();
    jest.restoreAllMocks();
  });

  /** A sender of its own, as after a restart or in a second instance. */
  function sender(
    now?: () => Date,
    store = new PrismaOutboxStore(prisma),
  ): OutboxSender {
    const created = new OutboxSender(
      store,
      send,
      { sources: ['demo'], reminderMs: HOUR },
      now,
    );
    senders.push(created);
    return created;
  }

  const create = (source: string | null = 'demo') =>
    prisma.outboxEvent.create({
      data: {
        type: 'source.down',
        severity: 'critical',
        source,
        occurredAt: new Date(),
        message: 'demo: down',
        details: { reason: 'timeout', failures: 5 },
      },
    });

  async function until(done: () => Promise<boolean> | boolean) {
    for (let attempt = 0; attempt < 250; attempt += 1) {
      if (await done()) return;
      await pause(20);
    }
    throw new Error('Not reached within 5 s');
  }

  const row = (id: string) =>
    prisma.outboxEvent.findUniqueOrThrow({ where: { id } });

  it('delivers an event later, with one id, once the receiver is up', async () => {
    const { id } = await create();
    receiver.answer.status = 503;
    const first = sender();
    first.wake();
    await until(async () => (await row(id)).attempts === 1);
    await first.onApplicationShutdown();
    const failed = await row(id);
    expect(failed.deliveredAt).toBeNull();
    expect(failed.claimedUntil).toBeNull();
    expect(failed.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());

    receiver.answer.status = 200;
    // As after a restart, once the pause is over.
    sender(() => new Date(Date.now() + 10_000)).wake();
    await until(async () => (await row(id)).deliveredAt !== null);

    expect(await row(id)).toMatchObject({ attempts: 2, nextAttemptAt: null });
    expect(
      receiver.deliveries.map(({ headers }) => headers['x-event-id']),
    ).toEqual([id, id]);
    const [{ headers, body }] = receiver.deliveries as [
      (typeof receiver.deliveries)[number],
    ];
    expect(headers['x-signature']).toBe(
      `sha256=${createHmac('sha256', SECRET)
        .update(`${headers['x-timestamp'] as string}.${body}`)
        .digest('hex')}`,
    );
  });

  it('delivers each event once with two senders', async () => {
    const events = [];
    for (let i = 0; i < 20; i += 1) events.push(await create(null));
    const both = [sender(), sender()];

    for (const one of both) one.wake();
    await until(
      async () =>
        (await prisma.outboxEvent.count({ where: { deliveredAt: null } })) ===
        0,
    );
    await Promise.all(both.map((one) => one.onApplicationShutdown()));

    const byId = (a: string, b: string) => a.localeCompare(b);
    expect(
      receiver.deliveries
        .map(({ headers }) => String(headers['x-event-id']))
        .sort(byId),
    ).toEqual(events.map(({ id }) => id).sort(byId));
  });

  it('writes one reminder with two senders, and none after the recovery', async () => {
    await prisma.sourceStatus.create({
      data: { source: 'demo', state: 'DOWN' },
    });
    const old = new Date(Date.now() - HOUR);
    await prisma.outboxEvent.create({
      data: {
        type: 'source.down',
        severity: 'critical',
        source: 'demo',
        occurredAt: old,
        deliveredAt: old,
        nextAttemptAt: null,
        message: 'demo: down',
        details: { reason: 'timeout', failures: 5 },
      },
    });
    const both = [sender(), sender()];

    for (const one of both) one.wake();
    await until(() => receiver.deliveries.length > 0);
    await Promise.all(both.map((one) => one.onApplicationShutdown()));

    expect(receiver.deliveries).toHaveLength(1);
    expect(await prisma.outboxEvent.count()).toBe(2);

    await prisma.sourceStatus.update({
      where: { source: 'demo' },
      data: { state: 'HEALTHY' },
    });
    // A shutdown right after the wake would end the run before it gets to the
    // reminders, so it waits for that step to begin.
    const store = new PrismaOutboxStore(prisma);
    const whileDown = jest.spyOn(store, 'whileDown');
    const later = sender(() => new Date(Date.now() + 2 * HOUR), store);
    later.wake();
    await until(() => whileDown.mock.calls.length > 0);
    await later.onApplicationShutdown();

    expect(await prisma.outboxEvent.count()).toBe(2);
  });
});
