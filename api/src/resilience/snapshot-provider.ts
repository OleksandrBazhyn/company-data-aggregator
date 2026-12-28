import { Logger } from '@nestjs/common';
import { MemoryStore } from './memory-store.js';
import {
  type CompanyDataProvider,
  type DataCategory,
  DEFAULT_PROVIDER_TIMEOUT_MS,
  type FetchOptions,
  type ProviderFailure,
  type ProviderResponse,
  type ProviderRole,
} from '../providers/provider.interface.js';
import type { Snapshot, SnapshotStore } from './snapshot-store.js';

/** A sleeping database needs several seconds to wake up (D-19). */
export const SNAPSHOT_READ_TIMEOUT_MS = 4500;

/** Part of the read time: after it the snapshot is read despite the write. */
export const SNAPSHOT_WRITE_WAIT_MS = 1000;

/** How long a lookup waits to learn whether it needs a call at all (D-15). */
export const RECALL_TIMEOUT_MS = 1000;

/** How many failed or unfinished deletes are remembered. */
export const MAX_FORGOTTEN = 10_000;

/** Keeps the deadlines of the outer layers behind the end of a slow read. */
const DEADLINE_SLACK_MS = 500;

interface CodeState {
  /** Calls and writes that still need this entry. */
  users: number;
  /** The latest started call whose answer was queued for the store. */
  written: number;
  /** Grows each time the source says it has no such company. */
  absences: number;
  /** Settles when the queue is empty; never rejects. */
  writing?: Promise<void>;
  /** The write waiting behind the running one; a newer one replaces it. */
  next?: Write;
}

/**
 * Whether anything may answer for a source which has failed: a snapshot, or
 * another source (D-10).
 */
export function mayStandIn({
  errorClass,
  noStandIn,
}: ProviderFailure): boolean {
  return errorClass !== 'our_fault' && !noStandIn;
}

/** A stored answer given to a caller which may then spare the source a call. */
export interface Recalled extends Snapshot {
  /**
   * `false` once the source has refused our access or said that it has no such
   * company, so that nothing may be given in its place any more.
   */
  stands(): boolean;
}

/** A snapshot read ahead of the moment it may be needed. */
export interface PreparedSnapshot {
  /**
   * The snapshot, marked stale, if it has been read and may still be served;
   * otherwise the failure. Synchronous, so that it fits into a deadline.
   */
  take(): ProviderResponse;
  /** To be called once, when the snapshot is no longer wanted. */
  done(): void;
}

interface Write {
  call: number;
  run: () => Promise<void>;
}

/**
 * Remembers the last complete answer of a source and gives it, marked as stale,
 * when the source fails (D-3, D-10, D-11). It wraps the source with its retries,
 * which end within their `timeoutMs`, so that only a final failure gets a
 * snapshot, and before the outer deadlines do.
 */
export class SnapshotProvider implements CompanyDataProvider {
  readonly name: string;
  readonly categories: readonly DataCategory[];
  readonly ttl: CompanyDataProvider['ttl'];
  readonly role: ProviderRole;
  readonly standsInFor?: string;
  /** The time of the source plus the time to read a snapshot after it. */
  readonly timeoutMs: number;
  readonly concurrency?: number;
  private readonly logger = new Logger(SnapshotProvider.name);
  private readonly states = new Map<string, CodeState>();
  /**
   * Companies the source no longer has while their snapshot may still be stored,
   * by the call that learned it. A restart loses this.
   */
  private readonly forgotten = new Map<string, number>();
  private calls = 0;
  /** Recalled snapshots, kept while the source would count as fresh (D-19). */
  private readonly recalled: MemoryStore<Snapshot>;
  /** The number of the latest absence of a company, in the order of learning. */
  private readonly absentAt = new Map<string, number>();
  private absences = 0;
  /**
   * Whether the source rejected our key or login in its latest answer that
   * tells, and the call that got it. An answer may arrive after every client has
   * left, and no snapshot may stand in for it then (D-10).
   */
  private access = { call: 0, refused: false };

  constructor(
    private readonly provider: CompanyDataProvider,
    private readonly store: SnapshotStore,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.recalled = new MemoryStore({ now });
    this.name = provider.name;
    this.categories = provider.categories;
    this.ttl = provider.ttl;
    this.role = provider.role;
    this.standsInFor = provider.standsInFor;
    this.concurrency = provider.concurrency;
    this.timeoutMs =
      (provider.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS) +
      SNAPSHOT_READ_TIMEOUT_MS +
      DEADLINE_SLACK_MS;
  }

  async fetch(
    code: string,
    options: FetchOptions = {},
  ): Promise<ProviderResponse> {
    const state = this.acquire(code);
    const call = ++this.calls;

    try {
      const response = await this.ask(code, options);
      this.noteAccess(response, call);
      if (response.status === 'failed') {
        return await this.fallBack(code, response, state);
      }
      this.remember(code, response, state, call);
      return response;
    } finally {
      this.release(code, state);
    }
  }

  /**
   * Asks the source past the snapshots: nothing of the answer is kept, except
   * what it says about our access. A rejection is left to the caller, who knows
   * what of it may be logged.
   */
  async probe(code: string): Promise<ProviderResponse> {
    const call = ++this.calls;
    const response = await this.provider.fetch(code);
    this.noteAccess(response, call);
    return response;
  }

  /** Starts to read a snapshot for a source that has not answered yet. */
  standIn(code: string, failure: ProviderFailure): PreparedSnapshot {
    // One hold for the read, one until the caller is done with the answer.
    const state = this.acquire(code);
    this.acquire(code);
    const { absences } = state;
    let read: ProviderResponse = failure;
    void this.fallBack(code, failure, state)
      .then((response) => {
        read = response;
      })
      .finally(() => this.release(code, state));

    return {
      take: () =>
        this.access.refused || state.absences !== absences
          ? { ...failure, noStandIn: true }
          : read,
      done: () => this.release(code, state),
    };
  }

  /**
   * The stored answer, of any age: none if the database is slow or broken, or if
   * the source has since taken it back. Read once while the source is fresh.
   */
  async recall(code: string, timeoutMs: number): Promise<Recalled | undefined> {
    const since = this.absences;
    const stands = () =>
      !this.access.refused && (this.absentAt.get(code) ?? 0) <= since;
    if (!stands()) return undefined;

    const kept = this.recalled.get(code);
    if (kept) return { ...kept, stands };

    const state = this.acquire(code);
    const { written } = state;
    try {
      const snapshot = await within(
        timeoutMs,
        this.load(code, state),
        readTimedOut,
      );
      if (!snapshot || !stands()) return undefined;
      // Not while a newer answer is on its way into the store.
      if (!state.writing && state.written === written) {
        this.recalled.set(code, snapshot, this.ttl.freshSec * 1000);
      }
      return { ...snapshot, stands };
    } catch (error) {
      this.report('read', error);
      return undefined;
    } finally {
      this.release(code, state);
    }
  }

  /** The call to the source; never rejects. */
  private async ask(
    code: string,
    options: FetchOptions,
  ): Promise<ProviderResponse> {
    try {
      return await this.provider.fetch(code, options);
    } catch (error) {
      // A rejection is a bug in the provider (D-22).
      this.logger.error(`Provider "${this.name}" rejected`, error);
      return { status: 'failed', errorClass: 'bad_content', reason: 'parse' };
    }
  }

  /**
   * Only a rejected key or login (`our_fault` with reason `auth`) and an answer
   * that proves the access works change the mark. A rejected input is about one
   * code, and other failures do not say whether we would be let in.
   */
  private noteAccess(response: ProviderResponse, call: number): void {
    const refused = response.status === 'failed';
    if (
      refused &&
      (response.errorClass !== 'our_fault' || response.reason !== 'auth')
    ) {
      return;
    }
    if (call < this.access.call) return;
    this.access = { call, refused };
  }

  /**
   * Stores a complete answer and drops what a proven absence outdates. Does not
   * wait for the database: a slow write must not delay a live answer.
   */
  private remember(
    code: string,
    response: ProviderResponse,
    state: CodeState,
    call: number,
  ): void {
    let run: () => Promise<void>;
    if (response.status === 'not_found') {
      run = () => this.store.delete(this.name, code);
    } else if (response.status === 'found' && !response.unavailable?.length) {
      const snapshot = {
        // A copy: the consumer gets the answer before the write is over.
        data: structuredClone(response.data),
        fetchedAt: response.fetchedAt,
      };
      run = () => this.store.save(this.name, code, snapshot);
    } else {
      return;
    }
    // A slow call must not undo the answer of one that started after it.
    if (call < state.written) return;

    state.written = call;
    this.recalled.delete(code);
    if (response.status === 'not_found') {
      state.absences += 1;
      this.noteAbsence(code);
      this.forget(code, call);
    }
    this.enqueue(code, state, { call, run });
  }

  private forget(code: string, call: number): void {
    this.forgotten.delete(code);
    this.forgotten.set(code, call);
    if (this.forgotten.size > MAX_FORGOTTEN) {
      this.forgotten.delete(this.forgotten.keys().next().value!);
    }
  }

  private noteAbsence(code: string): void {
    this.absentAt.delete(code);
    this.absentAt.set(code, ++this.absences);
    if (this.absentAt.size > MAX_FORGOTTEN) {
      this.absentAt.delete(this.absentAt.keys().next().value!);
    }
  }

  private enqueue(code: string, state: CodeState, write: Write): void {
    state.next = write;
    if (state.writing) return;
    state.users += 1;
    state.writing = this.drain(code, state);
  }

  /**
   * One write at a time per code, so that a hung one cannot land after a newer
   * one: the newer one has not been sent yet.
   */
  private async drain(code: string, state: CodeState): Promise<void> {
    while (state.next) {
      const { call, run } = state.next;
      state.next = undefined;
      try {
        await run();
        // Whatever this call stored is at least as new as the absence.
        if ((this.forgotten.get(code) ?? Infinity) <= call) {
          this.forgotten.delete(code);
        }
      } catch (error) {
        this.report('write', error);
      }
    }
    state.writing = undefined;
    this.release(code, state);
  }

  private acquire(code: string): CodeState {
    const state = this.states.get(code) ?? {
      users: 0,
      written: 0,
      absences: 0,
    };
    this.states.set(code, state);
    state.users += 1;
    return state;
  }

  private release(code: string, state: CodeState): void {
    state.users -= 1;
    if (state.users === 0) this.states.delete(code);
  }

  /** The failure itself, unless a snapshot may stand in for it (D-10). */
  private async fallBack(
    code: string,
    failure: ProviderFailure,
    state: CodeState,
  ): Promise<ProviderResponse> {
    if (!mayStandIn(failure)) return failure;

    let snapshot: Snapshot | undefined;
    try {
      snapshot = await within(
        SNAPSHOT_READ_TIMEOUT_MS,
        this.load(code, state),
        readTimedOut,
      );
    } catch (error) {
      this.report('read', error);
      return failure;
    }

    // Only here, while this call still holds the state of the code: a read that
    // outlived its deadline must not write anything.
    const absentSince = this.forgotten.get(code);
    if (absentSince !== undefined) {
      if (!state.writing) {
        this.enqueue(code, state, {
          call: absentSince,
          run: () => this.store.delete(this.name, code),
        });
      }
      return failure;
    }

    if (!snapshot) return failure;
    const age = this.now().getTime() - Date.parse(snapshot.fetchedAt);
    if (age > this.ttl.staleSec * 1000) return failure;

    return {
      status: 'found',
      data: snapshot.data,
      fetchedAt: snapshot.fetchedAt,
      stale: { errorClass: failure.errorClass, reason: failure.reason },
    };
  }

  /**
   * Lets a write finish first, but does not depend on it. Only reads: it may go
   * on after the caller has stopped waiting.
   */
  private async load(
    code: string,
    state: CodeState,
  ): Promise<Snapshot | undefined> {
    if (state.writing) {
      await within(SNAPSHOT_WRITE_WAIT_MS, state.writing, () => undefined);
    }
    // A delete may finish while the query, which still sees the row, is running.
    const absent = this.forgotten.has(code);
    const snapshot = await this.store.load(this.name, code);
    return absent ? undefined : snapshot;
  }

  /** Without the message: a database error may quote the data it was given. */
  private report(operation: 'read' | 'write', error: unknown): void {
    const { name, code } = error as { name?: string; code?: string };
    this.logger.error(
      `Snapshot ${operation} failed for "${this.name}": ${code ?? name}`,
    );
  }
}

function readTimedOut(): never {
  throw Object.assign(new Error(), { name: 'SnapshotReadTimeout' });
}

/** The result of `work`, or of `expire` if `work` takes longer than `ms`. */
async function within<T>(
  ms: number,
  work: Promise<T>,
  expire: () => T,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      try {
        resolve(expire());
      } catch (error) {
        reject(error as Error);
      }
    }, ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
