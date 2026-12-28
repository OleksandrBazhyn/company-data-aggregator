import type {
  CompanyDataProvider,
  DataCategory,
  FetchOptions,
  ProviderResponse,
  ProviderResult,
  ProviderRole,
} from './provider.interface.js';

/**
 * What the core takes of a source whose empty answer proves nothing: a fallback,
 * or one of the support partner. It wraps the source under the cache, so that
 * nothing else of an answer is kept or passed on:
 * - only the categories the source declares;
 * - no certificate called valid: its list does not tell revocations;
 * - an empty answer, or "no such company", proves nothing and is not cached.
 */
export class FallbackContent implements CompanyDataProvider {
  readonly name: string;
  readonly categories: readonly DataCategory[];
  readonly ttl: CompanyDataProvider['ttl'];
  readonly role: ProviderRole;
  readonly standsInFor?: string;
  readonly timeoutMs?: number;
  readonly concurrency?: number;

  constructor(
    private readonly provider: CompanyDataProvider,
    private readonly probeCode: string | undefined,
  ) {
    this.name = provider.name;
    this.categories = provider.categories;
    this.ttl = provider.ttl;
    this.role = provider.role;
    this.standsInFor = provider.standsInFor;
    this.timeoutMs = provider.timeoutMs;
    this.concurrency = provider.concurrency;
  }

  async fetch(code: string, options?: FetchOptions): Promise<ProviderResponse> {
    const response = await this.provider.fetch(code, options);
    if (response.status !== 'found' && response.status !== 'not_found') {
      return response;
    }
    if (response.status === 'found') {
      const data = this.declared(response.data);
      // Requests only fill in certificates, so alone they are no data.
      const given = Object.entries(data).some(
        ([category, value]) =>
          category !== 'certificateRequests' &&
          value &&
          (!Array.isArray(value) || value.length > 0),
      );
      if (given) return { ...response, data };
    }
    // The probe code is known to have data (D-5).
    return code === this.probeCode
      ? { status: 'failed', errorClass: 'bad_content', reason: 'parse' }
      : { status: 'unknown', fetchedAt: response.fetchedAt };
  }

  private declared(data: ProviderResult): ProviderResult {
    const own: ProviderResult = Object.fromEntries(
      Object.entries(data).filter(([category]) =>
        (this.categories as readonly string[]).includes(category),
      ),
    );
    const partner: unknown = own.supportPartner;
    if (typeof partner !== 'string' || !partner.trim()) {
      delete own.supportPartner;
    }
    if (own.certificates) {
      own.certificates = own.certificates.map((c) =>
        c.status === 'REVOKED' || c.status === 'BLOCKED'
          ? c
          : { ...c, status: 'UNKNOWN' },
      );
    }
    return own;
  }
}
