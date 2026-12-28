import { Logger } from '@nestjs/common';
import {
  type CompanyDataProvider,
  type DataCategory,
  DEFAULT_PROVIDER_TIMEOUT_MS,
  type FetchOptions,
  type ProviderResponse,
  type ProviderRole,
} from '../providers/provider.interface.js';
import type { GuardedProvider, LimitedFetchOptions } from './limit-provider.js';

interface Attempt {
  response: ProviderResponse;
  /** `false` if the limit or the breaker kept the call away from the source. */
  sent: boolean;
}

/** The longest pause before the second attempt. */
export const RETRY_BASE_DELAY_MS = 200;

/**
 * Gives every attempt the timeout of the source and asks once more after a
 * `transient` failure (D-10, D-12). It wraps the source itself, so that the
 * layers above see one call with its final outcome. A rejection is not retried,
 * and neither is a call that never reached the source or one an open breaker
 * would refuse.
 */
export class RetryProvider implements CompanyDataProvider {
  readonly name: string;
  readonly categories: readonly DataCategory[];
  readonly ttl: CompanyDataProvider['ttl'];
  readonly role: ProviderRole;
  readonly standsInFor?: string;
  /** The longest that both attempts and the pause between them may take. */
  readonly timeoutMs: number;
  readonly concurrency?: number;
  private readonly attemptTimeoutMs: number;
  private readonly logger = new Logger(RetryProvider.name);

  constructor(
    private readonly provider: GuardedProvider,
    private readonly random: () => number = Math.random,
  ) {
    this.name = provider.name;
    this.categories = provider.categories;
    this.ttl = provider.ttl;
    this.role = provider.role;
    this.standsInFor = provider.standsInFor;
    this.concurrency = provider.concurrency;
    this.attemptTimeoutMs = provider.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
    this.timeoutMs = 2 * this.attemptTimeoutMs + RETRY_BASE_DELAY_MS;
  }

  async fetch(
    code: string,
    options: FetchOptions = {},
  ): Promise<ProviderResponse> {
    const { signal } = options;
    const { response: first, sent } = await this.attempt(code, options);
    if (
      !sent ||
      first.status !== 'failed' ||
      first.errorClass !== 'transient' ||
      this.provider.refusal?.()
    ) {
      return first;
    }
    // Full jitter: callers that failed together do not come back together.
    await pause(this.random() * RETRY_BASE_DELAY_MS, signal);
    // The breaker may have opened during the pause.
    if (signal?.aborted || this.provider.refusal?.()) return first;
    this.logger.warn(
      `Retrying "${this.name}" after a transient failure (${first.reason}), attempt 2 of 2`,
    );
    const second = await this.attempt(code, options);
    // What the source did say is worth more than a refusal to ask it again.
    return second.sent ? second.response : first;
  }

  private async attempt(code: string, options: FetchOptions): Promise<Attempt> {
    const controller = new AbortController();
    const signal = options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal;
    let timer: NodeJS.Timeout | undefined;
    let sent = true;
    const attemptOptions: LimitedFetchOptions = {
      ...options,
      signal,
      onSent: (value) => (sent = value),
    };
    // The signal only asks the source to stop, so the race enforces the timeout.
    const deadline = new Promise<ProviderResponse>((resolve) => {
      timer = setTimeout(() => {
        resolve({
          status: 'failed',
          errorClass: 'transient',
          reason: 'timeout',
        });
        controller.abort();
      }, this.attemptTimeoutMs);
    });

    try {
      const response = await Promise.race([
        this.provider.fetch(code, attemptOptions),
        deadline,
      ]);
      return { response, sent };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Ends early if the signal aborts. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}
