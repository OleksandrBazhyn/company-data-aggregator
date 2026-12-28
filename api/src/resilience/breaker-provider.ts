import { Logger } from '@nestjs/common';
import type {
  CompanyDataProvider,
  DataCategory,
  ProviderFailure,
  ProviderResponse,
  ProviderRole,
} from '../providers/provider.interface.js';
import type { LimitedFetchOptions } from './limit-provider.js';

export const DEFAULT_BREAKER_FAILURES = 5;
export const DEFAULT_BREAKER_PAUSE_SEC = 60;

export interface BreakerOptions {
  /** Failures in a row that open the breaker. */
  failures: number;
  pauseMs: number;
  /**
   * Told of every call that reached the source, once. `current` is `false` for a
   * call older than the latest opening or closing.
   */
  onCall?: (
    response: ProviderResponse,
    durationMs: number,
    current: boolean,
  ) => void;
  /** Told of every opening, with the failure behind it. */
  onOpen?: (failure: ProviderFailure) => void;
}

export type BreakerState = 'closed' | 'open' | 'half-open';

/**
 * Stops asking a source that keeps failing (D-13). While open it answers with
 * the failure that opened it; after the pause one call is let through, and its
 * outcome closes the breaker or opens it again. `our_fault` changes nothing.
 *
 * It wraps the source itself, under the limit and the retries, so that only
 * calls which reach the source are counted (D-28). The only thing that aborts
 * such a call is the deadline of an attempt or one that outlasts it, so an abort
 * is a timeout of the source, whatever the source answers afterwards.
 */
export class BreakerProvider implements CompanyDataProvider {
  readonly name: string;
  readonly categories: readonly DataCategory[];
  readonly ttl: CompanyDataProvider['ttl'];
  readonly role: ProviderRole;
  readonly standsInFor?: string;
  readonly timeoutMs?: number;
  readonly concurrency?: number;
  private readonly logger = new Logger(BreakerProvider.name);
  private current: BreakerState = 'closed';
  private failures = 0;
  private openUntil = 0;
  private lastFailure?: ProviderFailure;
  private trying = false;
  /** Grows on every opening and closing; outcomes of older calls are ignored. */
  private period = 0;

  constructor(
    private readonly provider: CompanyDataProvider,
    private readonly options: BreakerOptions,
    /** Monotonic, so that a change of the system time cannot move the pause. */
    private readonly now: () => number = () => performance.now(),
  ) {
    this.name = provider.name;
    this.categories = provider.categories;
    this.ttl = provider.ttl;
    this.role = provider.role;
    this.standsInFor = provider.standsInFor;
    this.timeoutMs = provider.timeoutMs;
    this.concurrency = provider.concurrency;
  }

  /** `half-open` as soon as the pause is over: the next call is a trial. */
  get state(): BreakerState {
    return this.current === 'open' && this.now() >= this.openUntil
      ? 'half-open'
      : this.current;
  }

  /** The answer to a call made now, if it may not go to the source. */
  refusal(): ProviderFailure | undefined {
    const allowed =
      this.current === 'closed' ||
      (this.current === 'open' ? this.now() >= this.openUntil : !this.trying);
    return allowed ? undefined : { ...this.lastFailure! };
  }

  async fetch(
    code: string,
    options: LimitedFetchOptions = {},
  ): Promise<ProviderResponse> {
    const { onSent, ...sourceOptions } = options;
    const refused = this.refusal();
    if (refused) {
      onSent?.(false);
      return refused;
    }
    if (this.current === 'open') {
      this.current = 'half-open';
      this.logger.log(
        `The breaker of "${this.name}" is half-open after ${this.describe()}`,
      );
    }
    this.trying = this.current === 'half-open';

    const { period } = this;
    const { signal } = sourceOptions;
    let settled = false;
    const startedAt = this.now();
    const settle = (response: ProviderResponse) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abandon);
      const current = period === this.period;
      this.options.onCall?.(response, this.now() - startedAt, current);
      if (current) this.record(response);
    };
    const abandon = () =>
      settle({ status: 'failed', errorClass: 'transient', reason: 'timeout' });
    signal?.addEventListener('abort', abandon, { once: true });

    try {
      const response = await this.provider.fetch(code, sourceOptions);
      settle(response);
      return response;
    } catch (error) {
      // A rejection is a bug in the provider (D-22).
      settle({ status: 'failed', errorClass: 'bad_content', reason: 'parse' });
      throw error;
    }
  }

  private record(response: ProviderResponse): void {
    this.trying = false;
    if (response.status !== 'failed') {
      this.failures = 0;
      if (this.current === 'half-open') this.close();
      return;
    }
    if (response.errorClass === 'our_fault') return;

    this.failures += 1;
    this.lastFailure = { ...response };
    if (
      this.current === 'half-open' ||
      this.failures >= this.options.failures
    ) {
      this.open();
    }
  }

  private open(): void {
    this.current = 'open';
    this.period += 1;
    this.openUntil = this.now() + this.options.pauseMs;
    this.logger.warn(
      `The breaker of "${this.name}" opened for ${this.options.pauseMs / 1000} s after ${this.describe()}`,
    );
    this.options.onOpen?.({ ...this.lastFailure! });
  }

  private close(): void {
    this.current = 'closed';
    this.period += 1;
    this.logger.log(
      `The breaker of "${this.name}" closed, the last failure was ${this.describe()}`,
    );
  }

  private describe(): string {
    return `${this.lastFailure!.errorClass}/${this.lastFailure!.reason}`;
  }
}
