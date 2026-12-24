import { AsyncLocalStorage } from 'node:async_hooks';
import {
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { type AlertEvent, reminderEvent } from './alert-event.js';
import type { OutboxRow, OutboxStore } from './outbox-store.js';

/** After the last pause, every next one is as long. */
const RETRY_PAUSES_MS = [10_000, 60_000, 300_000, 1_800_000, 7_200_000];

/** An event is not worth sending once it is this old. */
const EVENT_TTL_MS = 86_400_000;

/** Longer than a request and the write of its outcome take. */
const CLAIM_MS = 30_000;

/** Every step of a run is bounded by timeouts far shorter than this. */
const STUCK_MS = 60_000;

/** Resolves to `null` once the receiver accepts, and otherwise to why not. */
export type Send = (event: OutboxRow, at: Date) => Promise<string | null>;

export interface ReminderSettings {
  /** The sources in use: only they get reminders. */
  sources: string[];
  reminderMs: number;
}

const pause = (failures: number) =>
  RETRY_PAUSES_MS[Math.min(failures, RETRY_PAUSES_MS.length - 1)]!;

const expiry = (event: OutboxRow) => event.occurredAt.getTime() + EVENT_TTL_MS;

/** When a pending event may be sent. */
const readyAt = (event: OutboxRow) =>
  Math.max(event.nextAttemptAt!.getTime(), event.claimedUntil?.getTime() ?? 0);

/**
 * A source can get worse twice in one instant, and the database returns rows of
 * the same time in any order.
 */
const RANK: Record<AlertEvent['type'], number> = {
  'service.started': 0,
  'source.degraded': 1,
  'source.down': 2,
  'source.auth_failed': 3,
  'source.recovered': 4,
};

const before = (a: OutboxRow, b: OutboxRow) =>
  (a.occurredAt.getTime() - b.occurredAt.getTime() ||
    RANK[a.type] - RANK[b.type]) < 0;

/**
 * The events of a source go in order, so only its first one may be sent; those
 * about the service itself do not wait for each other.
 */
function heads(rows: OutboxRow[]): OutboxRow[] {
  const first = new Map<string, OutboxRow>();
  for (const row of rows) {
    if (row.source === null) continue;
    const found = first.get(row.source);
    if (!found || before(row, found)) first.set(row.source, row);
  }
  return rows.filter(
    (row) => row.source === null || first.get(row.source) === row,
  );
}

/**
 * Delivers the outbox to the webhook, at least once, and repeats the alert of a
 * source which stays down. Nothing polls the database (D-19): it looks when it
 * is woken by a new event, at the start, and then by one timer set for the next
 * thing which is due, if there is any. Without a receiver it does nothing.
 */
export class OutboxSender
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(OutboxSender.name);
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  /** Woken during a run, which may have read the outbox before. */
  private again = false;
  private stopped = false;
  /** Runs in a row which the database has failed. */
  private broken = 0;
  /** From a failed run until the database has answered a read again. */
  private unreachable = false;
  /** When the run in progress took its latest step. */
  private steppedAt = 0;
  /**
   * A request may wake the sender; a run and its timers must not keep the
   * context of that request, whose id would mark their log lines.
   */
  private readonly detached = AsyncLocalStorage.snapshot();

  constructor(
    private readonly store: OutboxStore,
    private readonly send: Send | undefined,
    private readonly reminders: ReminderSettings,
    private readonly now: () => Date = () => new Date(),
  ) {}

  onApplicationBootstrap(): void {
    this.wake();
  }

  /** Waits for the request in flight, which its timeout bounds. */
  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }

  /**
   * `false` after a run which the database failed, until it answers a read
   * again, or while a run hangs; always `true` without a receiver.
   */
  alive(): boolean {
    const stuck =
      this.running !== undefined &&
      this.now().getTime() - this.steppedAt > STUCK_MS;
    return !this.unreachable && !stuck;
  }

  /** Never waits and never throws: an event has been written. */
  wake(): void {
    if (!this.send || this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    clearTimeout(this.timer);
    const { send } = this;
    this.running = this.detached(() => this.run(send));
  }

  private async run(send: Send): Promise<void> {
    let next: number | undefined;
    do {
      this.again = false;
      try {
        next = await this.drain(send);
        this.broken = 0;
      } catch (error) {
        this.unreachable = true;
        next = this.now().getTime() + pause(this.broken);
        // Once for an outage. Without the message, which may quote the data.
        if (!this.broken) {
          const { name, code } = error as { name?: string; code?: string };
          this.logger.error(`Alert delivery stopped: ${code ?? name}`);
        }
        this.broken += 1;
      }
    } while (this.again && !this.stopped);
    this.running = undefined;
    if (next !== undefined && !this.stopped) {
      this.timer = setTimeout(
        () => this.wake(),
        Math.max(next - this.now().getTime(), 0),
      );
    }
  }

  /** Sends all that is due; returns when there will be something to do. */
  private async drain(send: Send): Promise<number | undefined> {
    while (!this.stopped) {
      this.steppedAt = this.now().getTime();
      const rows = await this.store.pending();
      this.unreachable = false;
      if (this.stopped) break;
      const now = this.now();
      const expired = rows.filter(
        (row) =>
          expiry(row) <= now.getTime() &&
          (!row.claimedUntil || row.claimedUntil <= now),
      );
      if (expired.length) {
        const dropped = await this.store.drop(
          expired.map((row) => row.id),
          now,
        );
        this.logger.warn(
          `Alert events dropped undelivered after a day: ${dropped}`,
        );
        continue;
      }
      const first = heads(rows);
      const due = first.find((row) => readyAt(row) <= now.getTime());
      if (due) {
        await this.deliver(send, due);
        continue;
      }
      const reminder = await this.remind();
      if (reminder.written) continue;
      const times = [...first.map(readyAt), ...reminder.times];
      return times.length ? Math.min(...times) : undefined;
    }
    return undefined;
  }

  private async deliver(send: Send, event: OutboxRow): Promise<void> {
    const now = this.now();
    const until = new Date(now.getTime() + CLAIM_MS);
    if (!(await this.store.claim(event.id, now, until))) return;
    // The claim then runs out, and the next start sends the event.
    if (this.stopped) return;

    const failure = await send(event, now);
    if (failure === null) {
      await this.store.delivered(event.id, this.now());
      return;
    }
    this.logger.warn(
      `Alert ${event.id} not delivered: ${failure}, attempt ${event.attempts + 1}`,
    );
    const next = this.now().getTime() + pause(event.attempts);
    // Not past its last day, when it is dropped and lets the next one go.
    await this.store.failed(event.id, new Date(Math.min(next, expiry(event))));
  }

  /**
   * Another `source.down` an interval after the latest one reached the receiver,
   * or was given up; none while one is still on its way.
   */
  private async remind(): Promise<{ written: boolean; times: number[] }> {
    const times: number[] = [];
    let written = false;
    for (const source of this.reminders.sources) {
      this.steppedAt = this.now().getTime();
      await this.store.whileDown(source, (last) => {
        if (!last || last.nextAttemptAt) return undefined;
        const now = this.now();
        const since = last.deliveredAt ?? last.droppedAt ?? last.occurredAt;
        const due = since.getTime() + this.reminders.reminderMs;
        if (due > now.getTime()) {
          times.push(due);
          return undefined;
        }
        written = true;
        return reminderEvent(last, now);
      });
    }
    return { written, times };
  }
}
