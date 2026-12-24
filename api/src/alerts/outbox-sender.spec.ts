import { AsyncLocalStorage } from 'node:async_hooks';
import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import type { AlertEvent } from './alert-event.js';
import { OutboxSender } from './outbox-sender.js';
import type { OutboxRow, OutboxStore } from './outbox-store.js';

const START = Date.UTC(2026, 0, 1);
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

interface Row extends OutboxRow {
  droppedAt: Date | null;
}

/** The outbox as the database keeps it. */
function memoryStore() {
  const rows: Row[] = [];
  const down = new Set<string>();
  let ids = 0;

  const add = (event: Partial<AlertEvent> = {}) => {
    const now = new Date();
    const row: Row = {
      type: 'source.down',
      severity: 'critical',
      source: 'demo',
      occurredAt: now,
      message: 'demo: down',
      details: { reason: 'timeout', failures: 5 },
      ...event,
      id: `event-${(ids += 1)}`,
      attempts: 0,
      nextAttemptAt: now,
      claimedUntil: null,
      deliveredAt: null,
      droppedAt: null,
    };
    rows.push(row);
    return row;
  };
  const find = (id: string) => rows.find((row) => row.id === id)!;

  const store = {
    pending: jest.fn<OutboxStore['pending']>(async () =>
      rows
        .filter((row) => row.nextAttemptAt)
        .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())
        .map((row) => ({ ...row })),
    ),
    claim: jest.fn<OutboxStore['claim']>(async (id, now, until) => {
      const row = find(id);
      if (
        !row.nextAttemptAt ||
        row.nextAttemptAt > now ||
        (row.claimedUntil && row.claimedUntil > now)
      ) {
        return false;
      }
      row.claimedUntil = until;
      return true;
    }),
    delivered: jest.fn<OutboxStore['delivered']>(async (id, at) => {
      Object.assign(find(id), {
        deliveredAt: at,
        nextAttemptAt: null,
        claimedUntil: null,
        attempts: find(id).attempts + 1,
      });
    }),
    failed: jest.fn<OutboxStore['failed']>(async (id, nextAttemptAt) => {
      Object.assign(find(id), {
        nextAttemptAt,
        claimedUntil: null,
        attempts: find(id).attempts + 1,
      });
    }),
    drop: jest.fn<OutboxStore['drop']>(async (ids, at) => {
      for (const id of ids) {
        Object.assign(find(id), { droppedAt: at, nextAttemptAt: null });
      }
      return ids.length;
    }),
    whileDown: jest.fn<OutboxStore['whileDown']>(async (source, decide) => {
      if (!down.has(source)) return;
      const last = rows.findLast(
        (row) => row.source === source && row.type === 'source.down',
      );
      const event = decide(last);
      if (event) add(event);
    }),
  };
  return { store, rows, down, add };
}

describe('OutboxSender', () => {
  let warn: jest.Spied<Logger['warn']>;
  let error: jest.Spied<Logger['error']>;
  let db: ReturnType<typeof memoryStore>;
  /** What the receiver answers: `null` when it accepts. */
  let answer: string | null;
  let sent: { id: string; at: number }[];
  const senders: OutboxSender[] = [];

  const send = async ({ id }: OutboxRow) => {
    sent.push({ id, at: Date.now() - START });
    return answer;
  };

  function sender(
    target: typeof send | undefined = send,
    sources = ['demo'],
  ): OutboxSender {
    const created = new OutboxSender(db.store, target, {
      sources,
      reminderMs: HOUR,
    });
    senders.push(created);
    return created;
  }

  const pass = (ms: number) => jest.advanceTimersByTimeAsync(ms);
  const start = async (service = sender()) => {
    service.onApplicationBootstrap();
    await pass(0);
    return service;
  };

  beforeEach(() => {
    jest.useFakeTimers({ now: START });
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    db = memoryStore();
    answer = null;
    sent = [];
  });
  afterEach(async () => {
    await Promise.all(senders.splice(0).map((s) => s.onApplicationShutdown()));
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('does not touch the database without a receiver', async () => {
    db.add();
    const service = new OutboxSender(db.store, undefined, {
      sources: ['demo'],
      reminderMs: HOUR,
    });

    service.onApplicationBootstrap();
    service.wake();
    await pass(DAY);

    for (const method of Object.values(db.store)) {
      expect(method).not.toHaveBeenCalled();
    }
    expect(jest.getTimerCount()).toBe(0);
  });

  it('delivers what waits at the start, and then sets no timer', async () => {
    const event = db.add();

    await start();

    expect(sent).toEqual([{ id: event.id, at: 0 }]);
    expect(event.deliveredAt).toEqual(new Date(START));
    expect(jest.getTimerCount()).toBe(0);
    const reads = db.store.pending.mock.calls.length;
    await pass(DAY);
    expect(db.store.pending).toHaveBeenCalledTimes(reads);
  });

  it('delivers an event when it is woken', async () => {
    const service = await start();
    const event = db.add();

    service.wake();
    await pass(0);

    expect(sent).toEqual([{ id: event.id, at: 0 }]);
  });

  it('tries again with growing pauses until the receiver is back', async () => {
    answer = 'HTTP 503';
    const event = db.add();

    await start();
    await pass(10 * SECOND + MINUTE + 5 * MINUTE + 30 * MINUTE);
    answer = null;
    await pass(2 * HOUR);

    expect(sent.map(({ at }) => at)).toEqual([
      0,
      10 * SECOND,
      70 * SECOND,
      370 * SECOND,
      2170 * SECOND,
      9370 * SECOND,
    ]);
    expect(new Set(sent.map(({ id }) => id))).toEqual(new Set([event.id]));
    expect(event.deliveredAt).not.toBeNull();
    expect(warn).toHaveBeenCalledWith(
      `Alert ${event.id} not delivered: HTTP 503, attempt 1`,
    );
    expect(jest.getTimerCount()).toBe(0);
  });

  it('drops an event a day old, and warns', async () => {
    answer = 'ECONNREFUSED';
    const event = db.add();

    await start();
    await pass(DAY);

    expect(event.droppedAt).toEqual(new Date(START + DAY));
    expect(event.deliveredAt).toBeNull();
    expect(sent.every(({ at }) => at < DAY)).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      'Alert events dropped undelivered after a day: 1',
    );
    expect(jest.getTimerCount()).toBe(0);
  });

  it('drops what piled up before there was a receiver', async () => {
    const old = db.add({ occurredAt: new Date(START - DAY) });
    const recent = db.add({
      source: null,
      occurredAt: new Date(START - DAY + SECOND),
    });

    await start();

    expect(sent).toEqual([{ id: recent.id, at: 0 }]);
    expect(old.droppedAt).toEqual(new Date(START));
  });

  it('sends the events of a source in their order, and others meanwhile', async () => {
    answer = 'HTTP 500';
    const down = db.add();
    const service = await start();
    answer = null;
    const recovered = db.add({
      type: 'source.recovered',
      occurredAt: new Date(START + SECOND),
    });
    const other = db.add({ source: 'other' });
    const started = db.add({ type: 'service.started', source: null });

    service.wake();
    await pass(0);
    expect(sent.map(({ id }) => id)).toEqual([down.id, other.id, started.id]);
    await pass(10 * SECOND);

    expect(sent.map(({ id }) => id).slice(3)).toEqual([down.id, recovered.id]);
  });

  it('sends the worsening of one instant from the lighter state to the worse', async () => {
    const at = new Date(START);
    // As Postgres may return rows of the same time: in any order.
    const auth = db.add({ type: 'source.auth_failed', occurredAt: at });
    const down = db.add({ type: 'source.down', occurredAt: at });
    const degraded = db.add({ type: 'source.degraded', occurredAt: at });

    await start();

    expect(sent.map(({ id }) => id)).toEqual([degraded.id, down.id, auth.id]);
  });

  it.each(['pending', 'claim'] as const)(
    'starts no request if stopped during %s',
    async (method) => {
      db.add();
      const service = sender();
      const real = db.store[method].getMockImplementation() as (
        ...args: unknown[]
      ) => Promise<never>;
      let stopped: Promise<void> | undefined;
      db.store[method].mockImplementationOnce((...args: unknown[]) => {
        stopped = service.onApplicationShutdown();
        return real(...args);
      });

      await start(service);
      await stopped;

      expect(sent).toEqual([]);
    },
  );

  it('keeps nothing of the request which woke it', async () => {
    const request = new AsyncLocalStorage<string>();
    const seen: (string | undefined)[] = [];
    const service = sender(async () => {
      seen.push(request.getStore());
      return null;
    });
    await start(service);
    db.add();

    request.run('a request', () => service.wake());
    await pass(0);

    expect(seen).toEqual([undefined]);
  });

  it('leaves a claimed event alone until the claim runs out', async () => {
    const event = db.add();
    // As after a sender which died while sending.
    event.claimedUntil = new Date(START + 30 * SECOND);

    await start();
    expect(sent).toEqual([]);
    await pass(30 * SECOND);

    expect(sent).toEqual([{ id: event.id, at: 30 * SECOND }]);
  });

  it('claims for longer than a request may take', async () => {
    db.add();

    await start();

    const [, now, until] = db.store.claim.mock.calls[0]!;
    expect(until.getTime() - now.getTime()).toBeGreaterThan(5 * SECOND);
  });

  it('delivers once with two senders', async () => {
    const event = db.add();
    const [first, second] = [sender(), sender()];

    first.onApplicationBootstrap();
    second.onApplicationBootstrap();
    await pass(MINUTE);

    expect(sent).toEqual([{ id: event.id, at: 0 }]);
  });

  it('backs off while the database is away, logging it once', async () => {
    const event = db.add();
    const asleep = Object.assign(new Error('secret'), { code: 'P1001' });
    for (let i = 0; i < 3; i += 1)
      db.store.pending.mockRejectedValueOnce(asleep);

    await start();
    await pass(10 * SECOND + MINUTE + 5 * MINUTE);

    expect(db.store.pending.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(sent).toEqual([{ id: event.id, at: 370 * SECOND }]);
    expect(error.mock.calls).toEqual([['Alert delivery stopped: P1001']]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('waits for the request in flight on shutdown, and starts no other', async () => {
    let release!: () => void;
    const event = db.add();
    const second = db.add({ source: 'other' });
    const service = sender(
      () => new Promise((done) => (release = () => done(null))),
    );
    await start(service);
    let stopped = false;

    const shutdown = service
      .onApplicationShutdown()
      .then(() => (stopped = true));
    await pass(0);
    expect(stopped).toBe(false);
    release();
    await shutdown;

    expect(event.deliveredAt).not.toBeNull();
    expect(second.deliveredAt).toBeNull();
    service.wake();
    await pass(DAY);
    expect(db.store.claim).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  describe('alive', () => {
    it('is alive without a receiver: there is nothing to deliver', () => {
      const service = new OutboxSender(db.store, undefined, {
        sources: ['demo'],
        reminderMs: HOUR,
      });

      expect(service.alive()).toBe(true);
    });

    it('is not while the database is away, and is again once it is back', async () => {
      db.store.pending.mockRejectedValueOnce(new Error());
      const service = await start();
      expect(service.alive()).toBe(false);

      await pass(10 * SECOND);

      expect(service.alive()).toBe(true);
    });

    it('is again after the first read which works, not only at the end of the run', async () => {
      db.store.pending.mockRejectedValueOnce(new Error());
      db.add();
      const service = await start(
        sender(() => new Promise((done) => setTimeout(() => done(null), 5000))),
      );
      expect(service.alive()).toBe(false);

      // The retry reads, and its request is still in flight.
      await pass(10 * SECOND);

      expect(service.alive()).toBe(true);
      await pass(5 * SECOND);
    });

    it('is not while a later step fails, however well the reads go', async () => {
      db.add();
      db.store.claim.mockRejectedValue(new Error());
      const service = await start();
      expect(service.alive()).toBe(false);

      await pass(10 * SECOND);
      expect(service.alive()).toBe(false);
      // The pauses still grow: 10 s, then a minute.
      await pass(59 * SECOND);
      expect(db.store.claim).toHaveBeenCalledTimes(2);
      await pass(SECOND);
      expect(db.store.claim).toHaveBeenCalledTimes(3);
    });

    it('is alive while the receiver refuses: the sender does its work', async () => {
      answer = 'HTTP 503';
      db.add();

      const service = await start();

      expect(service.alive()).toBe(true);
    });

    it('is not once a run has made no step for a minute', async () => {
      db.store.pending.mockReturnValueOnce(new Promise(() => {}));
      const service = new OutboxSender(db.store, send, {
        sources: ['demo'],
        reminderMs: HOUR,
      });
      service.onApplicationBootstrap();

      await pass(MINUTE);
      expect(service.alive()).toBe(true);
      await pass(1);

      expect(service.alive()).toBe(false);
    });

    it('stays alive over a long run which keeps stepping', async () => {
      for (let i = 0; i < 20; i += 1) db.add({ source: null });
      const service = await start(
        sender(
          () => new Promise((done) => setTimeout(() => done(null), 5 * SECOND)),
        ),
      );

      await pass(90 * SECOND);

      expect(service.alive()).toBe(true);
      await pass(10 * SECOND);
    });
  });

  describe('reminders of a source that is down', () => {
    it('repeats the event every hour, with a new id, until it recovers', async () => {
      db.down.add('demo');
      db.add();

      await start();
      await pass(2 * HOUR);
      db.down.delete('demo');
      await pass(DAY);

      expect(sent).toEqual([
        { id: 'event-1', at: 0 },
        { id: 'event-2', at: HOUR },
        { id: 'event-3', at: 2 * HOUR },
      ]);
      expect(db.rows[1]).toMatchObject({
        type: 'source.down',
        severity: 'critical',
        source: 'demo',
        message: 'demo: still down',
        details: { reason: 'timeout', failures: 5 },
      });
      expect(jest.getTimerCount()).toBe(0);
    });

    it('counts from the last event, also after a restart', async () => {
      db.down.add('demo');
      const event = db.add({ occurredAt: new Date(START - 50 * MINUTE) });
      Object.assign(event, {
        nextAttemptAt: null,
        deliveredAt: new Date(START - 50 * MINUTE),
      });

      await start();
      expect(sent).toEqual([]);
      await pass(10 * MINUTE);

      expect(sent).toEqual([{ id: 'event-2', at: 10 * MINUTE }]);
    });

    it('does not pile up while the receiver is down', async () => {
      db.down.add('demo');
      db.add();
      answer = 'HTTP 503';

      await start();
      await pass(5 * HOUR);
      expect(db.rows).toHaveLength(1);
      answer = null;
      await pass(2 * HOUR);

      // The late delivery is followed by a reminder an hour later, not at once.
      const delivered = db.rows[0]!.deliveredAt!.getTime() - START;
      await pass(HOUR);
      expect(sent.find(({ id }) => id === 'event-2')!.at).toBe(
        delivered + HOUR,
      );
    });

    it('counts from the drop of an event which never arrived', async () => {
      db.down.add('demo');
      db.add({ occurredAt: new Date(START - DAY) });

      await start();
      expect(sent).toEqual([]);
      await pass(HOUR);

      expect(sent).toEqual([{ id: 'event-2', at: HOUR }]);
    });

    it('is for the sources in use only', async () => {
      db.down.add('gone');
      db.add({ source: 'gone' });

      await start(sender(send, ['demo']));
      await pass(DAY);

      expect(sent).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(0);
    });
  });
});
