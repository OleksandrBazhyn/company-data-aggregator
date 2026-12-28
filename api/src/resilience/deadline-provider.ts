import { Logger } from '@nestjs/common';
import type {
  CompanyDataProvider,
  DataCategory,
  FetchOptions,
  ProviderFailure,
  ProviderResponse,
  ProviderRole,
} from '../providers/provider.interface.js';
import {
  type PreparedSnapshot,
  type Recalled,
  RECALL_TIMEOUT_MS,
  SNAPSHOT_READ_TIMEOUT_MS,
} from './snapshot-provider.js';

export const DEFAULT_REQUEST_DEADLINE_MS = 10_000;

/** What a source with a fallback leaves of the deadline, at most half of it. */
export const FALLBACK_RESERVE_MS = 2000;

/** What is kept of a deadline for a call which waits for another one. */
export function reserveOf(deadlineMs: number): number {
  return Math.min(FALLBACK_RESERVE_MS, Math.floor(deadlineMs / 2));
}

/** Lets the outer deadline fire after this one has answered. */
const DEADLINE_SLACK_MS = 500;

export interface DeadlineFetchOptions extends FetchOptions {
  /**
   * `performance.now()` of the start of the request, for a call made in the
   * course of it: the deadline then counts from that moment.
   */
  startedAt?: number;
}

/** What may answer for a source that has not (the snapshot layer). */
export interface StandIn {
  standIn(code: string, failure: ProviderFailure): PreparedSnapshot;
  recall(code: string, timeoutMs: number): Promise<Recalled | undefined>;
}

/** A source whose earlier answers can be had without a call to it. */
export interface Remembering extends CompanyDataProvider {
  /** The deadline of a request which its calls are held to. */
  readonly deadlineMs?: number;
  /** The cached answer, if it is fresh. */
  peek(code: string): ProviderResponse | undefined;
  /** The stored answer, of any age. */
  recall(code: string): Promise<Recalled | undefined>;
}

/**
 * Keeps a client from waiting longer than the deadline of a request (D-12). It
 * is the outermost layer: giving up here does not end the shared call below,
 * whose answer is still cached and stored.
 *
 * The snapshot is read while the source still has time, so that a sleeping
 * database (D-19) neither delays the response nor shortens the wait for the
 * source. A read not over by the deadline is left out.
 */
export class DeadlineProvider implements Remembering {
  readonly name: string;
  readonly categories: readonly DataCategory[];
  readonly ttl: CompanyDataProvider['ttl'];
  readonly role: ProviderRole;
  readonly standsInFor?: string;
  readonly timeoutMs: number;
  readonly concurrency?: number;
  private readonly logger = new Logger(DeadlineProvider.name);

  constructor(
    private readonly provider: CompanyDataProvider &
      Partial<Pick<Remembering, 'peek'>>,
    private readonly snapshots: StandIn,
    readonly deadlineMs: number,
  ) {
    this.name = provider.name;
    this.categories = provider.categories;
    this.ttl = provider.ttl;
    this.role = provider.role;
    this.standsInFor = provider.standsInFor;
    this.concurrency = provider.concurrency;
    this.timeoutMs = deadlineMs + DEADLINE_SLACK_MS;
  }

  peek(code: string): ProviderResponse | undefined {
    return this.provider.peek?.(code);
  }

  recall(code: string): Promise<Recalled | undefined> {
    // Time must be left for the call, should the answer not do.
    const half = Math.floor(this.deadlineMs / 2);
    return this.snapshots.recall(code, Math.min(RECALL_TIMEOUT_MS, half));
  }

  async fetch(
    code: string,
    { startedAt, ...options }: DeadlineFetchOptions = {},
  ): Promise<ProviderResponse> {
    const deadlineMs =
      startedAt === undefined
        ? this.deadlineMs
        : Math.max(0, this.deadlineMs - (performance.now() - startedAt));
    const controller = new AbortController();
    const signal = options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal;
    const timeout: ProviderFailure = {
      status: 'failed',
      errorClass: 'transient',
      reason: 'timeout',
    };
    let prepared: PreparedSnapshot | undefined;
    const reading = setTimeout(
      () => {
        prepared = this.snapshots.standIn(code, timeout);
      },
      Math.max(0, deadlineMs - SNAPSHOT_READ_TIMEOUT_MS),
    );
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<ProviderResponse>((resolve) => {
      timer = setTimeout(() => {
        this.logger.warn(
          `"${this.name}" did not answer within the deadline of the request`,
        );
        resolve(prepared?.take() ?? timeout);
        controller.abort();
      }, deadlineMs);
    });

    try {
      return await Promise.race([
        this.provider.fetch(code, { ...options, signal }),
        deadline,
      ]);
    } finally {
      clearTimeout(reading);
      clearTimeout(timer);
      prepared?.done();
    }
  }
}
