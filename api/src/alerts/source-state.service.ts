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
import type { SourceStateStore, StoredSource } from './source-state-store.js';

/** A sleeping database needs several seconds to wake up (D-19). */
export const STATE_LOAD_TIMEOUT_MS = 4500;

/** The time of the last success is not worth a write for every call. */
export const LAST_SUCCESS_WRITE_MS = 60_000;

interface Source {
  health: SourceHealth;
  /** When the time of the last success was last queued for the store. */
  writtenAt: number;
  /** Settles when the writes queued so far are over; never rejects. */
  writing: Promise<void>;
  /** A queued write of the state alone that has not started. */
  waiting?: StoredSource;
  /** The time of the last success the store has, or is about to get. */
  queuedSuccessAt: Date | null;
  /** Whether what is stored is known: it was read, or a change was written. */
  read: boolean;
  /** The state found in the store. */
  stored?: SourceState;
}

function latest(a: Date | null, b: Date | null): Date | null {
  return a && (!b || a > b) ? a : b;
}

/**
 * Follows the state of every source and keeps the history of its changes (D-13).
 * The state in memory is the one that counts: the store is written behind the
 * calls, and read at the start, so that a recovery is seen after a restart. If
 * that read fails, it is repeated before the next write of a source, and until
 * then only a change of state seen here is written over what is stored.
 */
export class SourceStateService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(SourceStateService.name);
  private readonly sources = new Map<string, Source>();

  constructor(
    private readonly store: SourceStateStore,
    private readonly thresholds: Thresholds,
    private readonly now: () => Date = () => new Date(),
  ) {}

  register(name: string): void {
    this.sources.set(name, {
      health: initialHealth(),
      writtenAt: -Infinity,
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
   * queued meanwhile. It runs once the server is closed and before the database
   * is, which is a global module and so comes last. A call to a source that
   * answers after the queues are empty is not recorded.
   */
  async onApplicationShutdown(): Promise<void> {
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
    };
    source.queuedSuccessAt = row.lastSuccessAt;
    source.stored = row.state;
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
    const { state, lastSuccessAt, lastFailureAt } = source.health;
    if (lastSuccessAt) source.writtenAt = this.now().getTime();
    source.queuedSuccessAt = lastSuccessAt;
    const current = { source: name, state, lastSuccessAt, lastFailureAt };
    if (!transition && source.waiting) {
      Object.assign(source.waiting, current);
      return;
    }
    // A later state must not slip into a write queued before a transition.
    source.waiting = transition ? undefined : current;
    const blind = source.stored === undefined;
    source.writing = source.writing
      .then(() => {
        if (source.waiting === current) source.waiting = undefined;
        return this.save(source, current, transition, blind);
      })
      .catch((error: unknown) => this.report('write', error, name));
  }

  /**
   * `blind` marks a write queued before the stored row was read: it may hold
   * older times, a better state, or a change which the store has already seen.
   */
  private async save(
    source: Source,
    current: StoredSource,
    transition: Transition | undefined,
    blind: boolean,
  ): Promise<void> {
    if (!source.read) {
      try {
        const [row] = await this.store.load([current.source]);
        this.restore(source, row);
      } catch (error) {
        this.report('read', error, current.source);
        // What was seen here is worth a record; a mere state is not.
        if (!transition) return;
      }
    }
    const { stored } = source;
    if (blind && stored) {
      // The times read meanwhile are newer than none.
      const { lastSuccessAt, lastFailureAt } = source.health;
      current = { ...current, lastSuccessAt, lastFailureAt };
      // A success after the change is not the one that came before it.
      if (transition && lastSuccessAt && lastSuccessAt <= transition.at) {
        transition = { ...transition, lastSuccessAt };
      }
    }
    // A healthy stored state takes nothing from what was seen before the read.
    if (blind && stored && stored !== 'healthy') {
      current.state = worst(current.state, stored);
      transition =
        transition && isWorse(transition.to, stored)
          ? { ...transition, from: worst(transition.from, stored) }
          : undefined;
    }
    await this.store.save(current, transition);
    source.read = true;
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
