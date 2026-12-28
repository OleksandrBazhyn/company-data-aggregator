import { Logger } from '@nestjs/common';
import {
  type CompanyDataProvider,
  type DataCategory,
  DEFAULT_PROVIDER_TIMEOUT_MS,
  type FetchOptions,
  type ProviderFailure,
  type ProviderResponse,
  type ProviderRole,
} from '../providers/provider.interface.js';

export const DEFAULT_PROVIDER_CONCURRENCY = 4;

/** Bounds the memory held for a source that stopped answering. */
export const MAX_QUEUED_CALLS = 100;

/** A source that may answer a call itself, without asking anyone (a breaker). */
export type GuardedProvider = CompanyDataProvider & {
  refusal?(): ProviderFailure | undefined;
};

export interface LimitedFetchOptions extends FetchOptions {
  /**
   * Told `false` when the call has to wait or is refused, and `true` if it goes
   * on to the source after all. Not told of a call that goes there at once.
   */
  onSent?: (sent: boolean) => void;
}

/**
 * Keeps the number of calls running against a source within its limit; the rest
 * wait in order of arrival (D-3). It wraps the source itself, under the retries:
 * the wait is a part of an attempt, and no slot is held during the pause between
 * attempts. A call waits for at most half the timeout of an attempt: one that
 * reached the source with less would time out through no fault of the source,
 * and the breaker would count it.
 */
export class LimitProvider implements CompanyDataProvider {
  readonly name: string;
  readonly categories: readonly DataCategory[];
  readonly ttl: CompanyDataProvider['ttl'];
  readonly role: ProviderRole;
  readonly standsInFor?: string;
  readonly timeoutMs?: number;
  readonly concurrency: number;
  private readonly maxWaitMs: number;
  private readonly logger = new Logger(LimitProvider.name);
  private running = 0;
  /** Starts the waiting calls; a set keeps the order of arrival. */
  private readonly queue = new Set<() => void>();

  constructor(private readonly provider: GuardedProvider) {
    this.name = provider.name;
    this.categories = provider.categories;
    this.ttl = provider.ttl;
    this.role = provider.role;
    this.standsInFor = provider.standsInFor;
    this.timeoutMs = provider.timeoutMs;
    this.maxWaitMs = (provider.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS) / 2;
    this.concurrency = provider.concurrency ?? DEFAULT_PROVIDER_CONCURRENCY;
    if (!Number.isInteger(this.concurrency) || this.concurrency < 1) {
      throw new Error(
        `The concurrency of "${this.name}" must be a positive integer`,
      );
    }
  }

  refusal(): ProviderFailure | undefined {
    return this.provider.refusal?.();
  }

  async fetch(
    code: string,
    { onSent, ...options }: LimitedFetchOptions = {},
  ): Promise<ProviderResponse> {
    const { signal } = options;
    if (signal?.aborted) {
      onSent?.(false);
      return queueRefusal();
    }
    // Such a call needs no slot and must not wait for one.
    const refused = this.refusal();
    if (refused) {
      onSent?.(false);
      return refused;
    }
    // A free slot is taken with no `await`: nothing can abort before the call.
    if (this.running < this.concurrency) this.running += 1;
    else {
      onSent?.(false);
      if (!(await this.waitForSlot(signal))) return queueRefusal();
      onSent?.(true);
    }
    // Held until the source really ends the call, even one aborted long ago.
    try {
      // Passed on: a breaker that opened during the wait refuses the call too.
      const sourceOptions: LimitedFetchOptions = { ...options, onSent };
      return await this.provider.fetch(code, sourceOptions);
    } finally {
      this.freeSlot();
    }
  }

  /** Resolves to `false` if the call is not to be made. */
  private waitForSlot(signal: AbortSignal | undefined): Promise<boolean> {
    if (this.queue.size >= MAX_QUEUED_CALLS) {
      this.logger.warn(
        `The queue of "${this.name}" is full, a call was refused`,
      );
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      const stopWaiting = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', leave);
      };
      const start = () => {
        stopWaiting();
        resolve(true);
      };
      const leave = () => {
        stopWaiting();
        this.queue.delete(start);
        this.logger.warn(
          `A call to "${this.name}" gave up in the queue, the source was not asked`,
        );
        resolve(false);
      };
      const timer = setTimeout(leave, this.maxWaitMs);
      this.queue.add(start);
      signal?.addEventListener('abort', leave, { once: true });
    });
  }

  private freeSlot(): void {
    const [next] = this.queue;
    if (!next) {
      this.running -= 1;
      return;
    }
    // The slot passes straight on, so that a new call cannot overtake the queue.
    this.queue.delete(next);
    next();
  }
}

function queueRefusal(): ProviderResponse {
  return { status: 'failed', errorClass: 'transient', reason: 'timeout' };
}
