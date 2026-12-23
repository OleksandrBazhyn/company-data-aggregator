import { Logger } from '@nestjs/common';
import type {
  CompanyDataProvider,
  DataCategory,
  FetchOptions,
  ProviderResponse,
  ProviderRole,
} from '../providers/provider.interface.js';

export const DEFAULT_PROVIDER_CONCURRENCY = 4;

/** Bounds the memory held for a source that stopped answering. */
export const MAX_QUEUED_CALLS = 100;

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
 * the wait is a part of an attempt, so its timeout is the deadline of the queue,
 * and no slot is held during the pause between attempts.
 */
export class LimitProvider implements CompanyDataProvider {
  readonly name: string;
  readonly categories: readonly DataCategory[];
  readonly ttl: CompanyDataProvider['ttl'];
  readonly role: ProviderRole;
  readonly timeoutMs?: number;
  private readonly limit: number;
  private readonly logger = new Logger(LimitProvider.name);
  private running = 0;
  /** Starts the waiting calls; a set keeps the order of arrival. */
  private readonly queue = new Set<() => void>();

  constructor(private readonly provider: CompanyDataProvider) {
    this.name = provider.name;
    this.categories = provider.categories;
    this.ttl = provider.ttl;
    this.role = provider.role;
    this.timeoutMs = provider.timeoutMs;
    this.limit = provider.concurrency ?? DEFAULT_PROVIDER_CONCURRENCY;
    if (!Number.isInteger(this.limit) || this.limit < 1) {
      throw new Error(
        `The concurrency of "${this.name}" must be a positive integer`,
      );
    }
  }

  async fetch(
    code: string,
    { onSent, ...options }: LimitedFetchOptions = {},
  ): Promise<ProviderResponse> {
    const { signal } = options;
    if (signal?.aborted) {
      onSent?.(false);
      return refusal();
    }
    // A free slot is taken with no `await`: nothing can abort before the call.
    if (this.running < this.limit) this.running += 1;
    else {
      onSent?.(false);
      if (!(await this.waitForSlot(signal))) return refusal();
      onSent?.(true);
    }
    // Held until the source really ends the call, even one aborted long ago.
    try {
      return await this.provider.fetch(code, options);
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
      const start = () => {
        signal?.removeEventListener('abort', leave);
        resolve(true);
      };
      const leave = () => {
        this.queue.delete(start);
        this.logger.warn(
          `A call to "${this.name}" gave up in the queue, the source was not asked`,
        );
        resolve(false);
      };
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

function refusal(): ProviderResponse {
  return { status: 'failed', errorClass: 'transient', reason: 'timeout' };
}
