import { Logger, type OnApplicationShutdown } from '@nestjs/common';
import type { CompanyRecord, CompanyStore } from './company-store.js';

export const MAX_PENDING_COMPANY_WRITES = 100;

/** How many pairs of source and company have their latest time remembered. */
export const MAX_REMEMBERED_TIMES = 10_000;

/** How long a shutdown waits for the queued writes. */
export const COMPANY_SHUTDOWN_MS = 5000;

export interface RecorderOptions {
  limit?: number;
  maxTimes?: number;
  shutdownMs?: number;
}

/**
 * Writes what the lookups found behind them, so that a slow or broken database
 * neither delays a response nor fails it. One write at a time.
 *
 * An answer older than one already taken from its source for the company is
 * dropped. That memory is of this process only: two instances on one database
 * do not order their writes, except for the VAT check, which the store guards.
 */
export class CompanyRecorder implements OnApplicationShutdown {
  private readonly logger = new Logger(CompanyRecorder.name);
  /** By content: requests which shared an answer queue it once. */
  private readonly pending = new Map<string, CompanyRecord>();
  /** `fetchedAt` of the newest answer, by source and code; ISO times sort. */
  private readonly latest = new Map<string, string>();
  private readonly limit: number;
  private readonly maxTimes: number;
  private readonly shutdownMs: number;
  private writing: Promise<void> | undefined;
  private inFlight = false;
  private full = false;
  /** Callers of `room` to be let go. */
  private readonly waiting: (() => void)[] = [];

  constructor(
    private readonly store: CompanyStore,
    {
      limit = MAX_PENDING_COMPANY_WRITES,
      maxTimes = MAX_REMEMBERED_TIMES,
      shutdownMs = COMPANY_SHUTDOWN_MS,
    }: RecorderOptions = {},
  ) {
    this.limit = limit;
    this.maxTimes = maxTimes;
    this.shutdownMs = shutdownMs;
  }

  record(record: CompanyRecord): void {
    const pair = `${record.source}:${record.code}`;
    if (record.fetchedAt < (this.latest.get(pair) ?? '')) return;

    const key = JSON.stringify(record);
    if (!this.pending.has(key) && this.pending.size >= this.limit) {
      if (!this.full) {
        this.logger.error('Company writes dropped: the queue is full');
      }
      this.full = true;
      return;
    }
    this.full = false;
    this.remember(pair, record.fetchedAt);
    this.pending.set(key, record);
    this.writing ??= Promise.resolve().then(() => this.drain());
  }

  /**
   * Resolves once at most half of the queue is taken, for a caller which can
   * wait, so that the records of the others are not dropped.
   */
  room(): Promise<void> {
    if (this.pending.size <= this.limit / 2) return Promise.resolve();
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  // Before the database disconnects: its module is global, so it comes last.
  async onApplicationShutdown(): Promise<void> {
    if (!this.writing) return;

    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        const lost = this.pending.size + Number(this.inFlight);
        this.logger.error(`Company writes not stored on shutdown: ${lost}`);
        this.pending.clear();
        this.letGo();
        resolve();
      }, this.shutdownMs);
    });
    await Promise.race([this.writing, expired]);
    clearTimeout(timer);
  }

  private letGo(): void {
    if (this.pending.size > this.limit / 2) return;
    for (const resolve of this.waiting.splice(0)) resolve();
  }

  private remember(pair: string, fetchedAt: string): void {
    // Set anew, so that the pair seen longest ago is the first to be forgotten.
    this.latest.delete(pair);
    this.latest.set(pair, fetchedAt);
    if (this.latest.size > this.maxTimes) {
      this.latest.delete(this.latest.keys().next().value!);
    }
  }

  private async drain(): Promise<void> {
    for (const [key, record] of this.pending) {
      this.pending.delete(key);
      this.letGo();
      this.inFlight = true;
      try {
        await this.store.save(record);
      } catch (error) {
        // Without the message: a database error may quote the data.
        const { name, code } = error as { name?: string; code?: string };
        this.logger.error(
          `Company write failed for "${record.source}": ${code ?? name}`,
        );
      }
      this.inFlight = false;
    }
    this.writing = undefined;
  }
}
