import { randomUUID } from 'node:crypto';
import {
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import type {
  ProviderFailure,
  ProviderResponse,
} from '../providers/provider.interface.js';
import {
  afterCall,
  afterOpen,
  type Change,
  initialHealth,
  isWorse,
  type SourceHealth,
  type SourceState,
  type Thresholds,
  type Transition,
  worst,
} from './source-state.js';
import type {
  RecordedTransition,
  SourceStateStore,
  StoredSource,
} from './source-state-store.js';

/** A sleeping database needs several seconds to wake up (D-19). */
export const STATE_LOAD_TIMEOUT_MS = 4500;

/** The time of the last success is not worth a write for every call. */
export const LAST_SUCCESS_WRITE_MS = 60_000;

interface Write {
  current: StoredSource;
  transition?: RecordedTransition;
  /** Queued before the stored row was read. */
  blind: boolean;
}

interface Source {
  health: SourceHealth;
  /** When the time of the last success was last queued for the store. */
  writtenAt: number;
  /**
   * What is still to be written, in order. A change stays until it is stored; a
   * state alone is dropped once it is tried.
   */
  queue: Write[];
  /** Whether a run over the queue is waiting to start. */
  scheduled: boolean;
  /** Settles when the runs scheduled so far are over; never rejects. */
  writing: Promise<void>;
  /** The time of the last success the store has, or is about to get. */
  queuedSuccessAt: Date | null;
  /** Whether what is stored is known: nothing is written until it is. */
  read: boolean;
  /** What was found in the store. */
  stored?: StoredSource;
}

function latest(a: Date | null, b: Date | null): Date | null {
  return a && (!b || a > b) ? a : b;
}

function earliest(a: Date | null, b: Date | null): Date | null {
  return a && (!b || a < b) ? a : b;
}

/**
 * Follows the state of every source and keeps the history of its changes (D-13).
 * The state in memory is the one that counts: the store is written behind the
 * calls, and read at the start, so that a recovery is seen after a restart. If
 * that read fails, it is repeated before the next write of a source, and nothing
 * is written until it succeeds. A change which cannot be written is kept and
 * tried again, before anything later, at the next write of its source and on
 * shutdown; there are no timers, which would keep the database awake (D-19).
 */
export class SourceStateService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(SourceStateService.name);
  private readonly sources = new Map<string, Source>();

  constructor(
    private readonly store: SourceStateStore,
    private readonly thresholds: Thresholds,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = randomUUID,
  ) {}

  register(name: string): void {
    this.sources.set(name, {
      health: initialHealth(),
      writtenAt: -Infinity,
      queue: [],
      scheduled: false,
      writing: Promise.resolve(),
      queuedSuccessAt: null,
      read: false,
    });
  }

  state(name: string): SourceState {
    return this.sources.get(name)!.health.state;
  }

  /** `current` is `false` for a call older than the latest opening or closing. */
  onCall(name: string, response: ProviderResponse, current: boolean): void {
    const source = this.sources.get(name)!;
    const at = this.now();
    const change = afterCall(
      source.health,
      response,
      current,
      at,
      this.thresholds,
    );
    const succeeded =
      change.health.lastSuccessAt !== source.health.lastSuccessAt;
    // Its time matters only while there is a recovery to wait for.
    const failedUnhealthy =
      change.health.lastFailureAt !== source.health.lastFailureAt &&
      change.health.state !== 'healthy';
    this.apply(name, source, change);
    if (
      change.transition ||
      failedUnhealthy ||
      (succeeded && at.getTime() - source.writtenAt >= LAST_SUCCESS_WRITE_MS)
    ) {
      this.write(name, source, change.transition);
    }
  }

  onOpen(name: string, failure: ProviderFailure): void {
    const source = this.sources.get(name)!;
    const change = afterOpen(source.health, failure, this.now());
    this.apply(name, source, change);
    if (change.transition) this.write(name, source, change.transition);
  }

  async onModuleInit(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(Object.assign(new Error(), { name: 'SourceStateReadTimeout' }));
      }, STATE_LOAD_TIMEOUT_MS);
    });
    try {
      const names = [...this.sources.keys()];
      const stored = await Promise.race([this.store.load(names), expired]);
      for (const name of names) {
        this.restore(
          this.sources.get(name)!,
          stored.find((row) => row.source === name),
        );
      }
    } catch (error) {
      this.report('read', error);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Writes what is still held back and waits for the writes, also for those
   * queued meanwhile. What has failed gets one more attempt. It runs once the
   * server is closed and before the database is, which is a global module and so
   * comes last. A call to a source that answers after the queues are empty is not
   * recorded.
   */
  async onApplicationShutdown(): Promise<void> {
    for (const [name, source] of this.sources) {
      if (source.queue.length) this.schedule(name, source);
    }
    let pending: Promise<void>[];
    do {
      for (const [name, source] of this.sources) {
        if (source.health.lastSuccessAt !== source.queuedSuccessAt) {
          this.write(name, source);
        }
      }
      pending = this.queues();
      await Promise.all(pending);
    } while (this.queues().some((queue, i) => queue !== pending[i]));

    for (const [name, { queue }] of this.sources) {
      const lost = queue.filter((write) => write.transition).length;
      if (lost) {
        this.logger.error(`Changes of state not stored for "${name}": ${lost}`);
      }
    }
  }

  private queues(): Promise<void>[] {
    return [...this.sources.values()].map((source) => source.writing);
  }

  /** Takes up what is stored, without losing anything worse seen since. */
  private restore(source: Source, row: StoredSource | undefined): void {
    source.read = true;
    if (!row) return;

    const { health } = source;
    source.health = {
      ...health,
      state: worst(health.state, row.state),
      lastSuccessAt: latest(health.lastSuccessAt, row.lastSuccessAt),
      lastFailureAt: latest(health.lastFailureAt, row.lastFailureAt),
      unhealthySince: earliest(health.unhealthySince, row.unhealthySince),
    };
    source.queuedSuccessAt = row.lastSuccessAt;
    source.stored = row;
  }

  private apply(name: string, source: Source, change: Change): void {
    source.health = change.health;
    if (!change.transition) return;

    const { from, to, errorClass, reason, failures } = change.transition;
    const cause = errorClass ? `${errorClass}/${reason}` : reason;
    this.logger.warn(
      `Source "${name}" went from ${from} to ${to}` +
        (cause ? ` after ${cause}, ${failures} in a row` : ''),
    );
  }

  /**
   * One write at a time per source, in the order of the changes. A state that
   * has not been sent yet takes the newer one, so that a slow database cannot
   * make the queue grow.
   */
  private write(name: string, source: Source, transition?: Transition): void {
    const { state, lastSuccessAt, lastFailureAt, unhealthySince } =
      source.health;
    if (lastSuccessAt) source.writtenAt = this.now().getTime();
    source.queuedSuccessAt = lastSuccessAt;
    const current = {
      source: name,
      state,
      lastSuccessAt,
      lastFailureAt,
      unhealthySince,
    };
    const last = source.queue.at(-1);
    if (!transition && last && !last.transition) {
      Object.assign(last.current, current);
    } else {
      source.queue.push({
        current,
        transition: transition && { ...transition, id: this.newId() },
        blind: !source.read,
      });
    }
    this.schedule(name, source);
  }

  private schedule(name: string, source: Source): void {
    if (source.scheduled) return;
    source.scheduled = true;
    source.writing = source.writing.then(() => {
      source.scheduled = false;
      return this.drain(name, source);
    });
  }

  /** Writes the queue of a source, up to a change that cannot be written. */
  private async drain(name: string, source: Source): Promise<void> {
    while (source.queue.length) {
      if (!source.read) {
        try {
          const [row] = await this.store.load([name]);
          this.restore(source, row);
        } catch (error) {
          this.report('read', error, name);
          return;
        }
      }
      const write = source.queue[0]!;
      // A state alone is not worth another attempt: a later one follows.
      if (!write.transition) source.queue.shift();
      try {
        await this.save(source, write);
      } catch (error) {
        this.report('write', error, name);
        if (write.transition) return;
        continue;
      }
      if (write.transition) source.queue.shift();
    }
  }

  /**
   * A blind write may hold older times, a better state, or a change which the
   * store has already seen.
   */
  private async save(source: Source, write: Write): Promise<void> {
    let { current, transition } = write;
    const { stored } = source;
    if (write.blind && stored) {
      // The times read meanwhile are newer than none.
      const { lastSuccessAt, lastFailureAt } = source.health;
      current = { ...current, lastSuccessAt, lastFailureAt };
      // A success after the change is not the one that came before it.
      if (transition && lastSuccessAt && lastSuccessAt <= transition.at) {
        transition = { ...transition, lastSuccessAt };
      }
    }
    // A healthy stored state takes nothing from what was seen before the read.
    if (write.blind && stored && stored.state !== 'healthy') {
      current = {
        ...current,
        state: worst(current.state, stored.state),
        // The stored trouble is older than anything seen here.
        unhealthySince: earliest(current.unhealthySince, stored.unhealthySince),
      };
      transition =
        transition && isWorse(transition.to, stored.state)
          ? {
              ...transition,
              from: worst(transition.from, stored.state),
              unhealthySince: current.unhealthySince,
            }
          : undefined;
    }
    await this.store.save(current, transition);
  }

  /** Without the message: a database error may quote the data it was given. */
  private report(
    operation: 'read' | 'write',
    error: unknown,
    name?: string,
  ): void {
    const { name: kind, code } = error as { name?: string; code?: string };
    const source = name ? ` for "${name}"` : '';
    this.logger.error(
      `Source state ${operation} failed${source}: ${code ?? kind}`,
    );
  }
}
