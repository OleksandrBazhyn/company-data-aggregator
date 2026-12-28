import type {
  CompanyDataProvider,
  DataCategory,
  FetchOptions,
  ProviderResponse,
  ProviderRole,
} from '../providers/provider.interface.js';
import type { KeyValueStore } from './key-value-store.js';

/** The answers worth repeating: complete data or a proven absence of it. */
export type CachedResponse = Extract<
  ProviderResponse,
  { status: 'found' | 'not_found' }
>;

export interface CacheEntry {
  response: CachedResponse;
  /** Order in which the call to the source started. */
  call: number;
}

/** Repeats the last answer of a source while it is fresh (D-3, D-11). */
export class CachedProvider implements CompanyDataProvider {
  readonly name: string;
  readonly categories: readonly DataCategory[];
  readonly ttl: CompanyDataProvider['ttl'];
  readonly role: ProviderRole;
  readonly standsInFor?: string;
  readonly timeoutMs?: number;
  readonly concurrency?: number;
  private calls = 0;

  constructor(
    private readonly provider: CompanyDataProvider,
    private readonly store: KeyValueStore<CacheEntry>,
  ) {
    this.name = provider.name;
    this.categories = provider.categories;
    this.ttl = provider.ttl;
    this.role = provider.role;
    this.standsInFor = provider.standsInFor;
    this.concurrency = provider.concurrency;
    this.timeoutMs = provider.timeoutMs;
  }

  /** The fresh answer, if there is one, without asking the source. */
  peek(code: string): CachedResponse | undefined {
    const cached = this.store.get(this.key(code));
    // Copies on the way in and out: a consumer must not change the cache.
    return cached && { ...structuredClone(cached.response), cached: true };
  }

  async fetch(
    code: string,
    options: FetchOptions = {},
  ): Promise<ProviderResponse> {
    if (!options.refresh) {
      const cached = this.peek(code);
      if (cached) return cached;
    }
    const key = this.key(code);

    const call = ++this.calls;
    const response = await this.provider.fetch(code, options);
    // A slow call must not overwrite the answer of one that started after it.
    if (isCacheable(response) && call > (this.store.get(key)?.call ?? 0)) {
      this.store.set(
        key,
        { response: structuredClone(response), call },
        this.ttl.freshSec * 1000,
      );
    }
    return response;
  }

  private key(code: string): string {
    return `${this.name}:${code}`;
  }
}

/** A failure, a partial or a stale answer must not stick (invariant 3). */
function isCacheable(response: ProviderResponse): response is CachedResponse {
  return (
    response.status === 'not_found' ||
    (response.status === 'found' &&
      !response.unavailable?.length &&
      !response.stale)
  );
}
