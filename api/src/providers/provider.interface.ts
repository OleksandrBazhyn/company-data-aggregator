import type { Certificate, License, VatInfo } from '../domain/types.js';

/** What a source knows about a company; a source may cover only a part of it. */
export interface ProviderResult {
  /** Company name; not every source knows it. */
  name?: string;
  licenses?: License[];
  certificates?: Certificate[];
  vat?: VatInfo;
}

export type DataCategory = keyof ProviderResult;

/** `auth` also covers "access denied". */
export type ProviderFailureReason =
  'timeout' | 'network' | 'http' | 'parse' | 'auth';

/**
 * "No data" and "broken source" are different answers, so both are explicit.
 * Expected failures are returned, not thrown; a rejected promise means a bug.
 */
export type ProviderResponse =
  | {
      status: 'found';
      data: ProviderResult;
      /** ISO 8601, so that the response survives JSON in the cache. */
      fetchedAt: string;
      /** Supported categories the source could not answer this time. */
      unavailable?: readonly DataCategory[];
    }
  | { status: 'not_found'; fetchedAt: string }
  /** The source answered, but it is impossible to tell either way. */
  | { status: 'unknown'; fetchedAt: string }
  | { status: 'failed'; reason: ProviderFailureReason };

export interface FetchOptions {
  /** Carries the deadline and cancellation of one call. */
  signal?: AbortSignal;
}

export interface CompanyDataProvider {
  readonly name: string;
  /** Which parts of `ProviderResult` this source is able to fill. */
  readonly categories: readonly DataCategory[];
  /** How long a result is fresh, and how long it may be served if the source fails. */
  readonly ttl: { readonly freshSec: number; readonly staleSec: number };
  /** `code` is an EDRPOU or a FOP tax number, already validated by the caller. */
  fetch(code: string, options?: FetchOptions): Promise<ProviderResponse>;
}

/** DI token for the list of enabled providers: interfaces do not exist at runtime. */
export const COMPANY_PROVIDERS = Symbol('COMPANY_PROVIDERS');
