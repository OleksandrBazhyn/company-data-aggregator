import type { CertificateRequest } from '../domain/enrich.js';
import type { Certificate, License, VatInfo } from '../domain/types.js';

/** What a source knows about a company; a source may cover only a part of it. */
export interface ProviderResult {
  /** Company name; not every source knows it. */
  name?: string;
  licenses?: License[];
  certificates?: Certificate[];
  /** Only fill in certificates; never given to the consumer. */
  certificateRequests?: CertificateRequest[];
  vat?: VatInfo;
  /** Who supports the company. Absent does not mean that nobody does. */
  supportPartner?: string;
}

export type DataCategory = keyof ProviderResult;

/** `auth` also covers "access denied". */
export type ProviderFailureReason =
  'timeout' | 'network' | 'http' | 'parse' | 'auth';

/**
 * Decides what the service may do about a failure (D-10), while the reason only
 * names what happened:
 * - `transient`: timeout, network, 408, 429, 5xx; worth retrying.
 * - `blocked`: access denied (403), possibly by the address of the host.
 * - `bad_content`: an answer without the expected data.
 * - `our_fault`: our request, input or key was rejected; old data must not hide it.
 */
export type ProviderErrorClass =
  'transient' | 'blocked' | 'bad_content' | 'our_fault';

export interface ProviderFailure {
  status: 'failed';
  errorClass: ProviderErrorClass;
  reason: ProviderFailureReason;
  /** Absent when the source gave no HTTP answer. */
  httpStatus?: number;
  /** Set by the core, never by a source: nothing may answer in its place. */
  noStandIn?: true;
}

/**
 * `primary` is asked for every lookup, `auxiliary` only adds details to data of
 * other sources, `fallback` stands in when a primary source fails.
 */
export type ProviderRole = 'primary' | 'auxiliary' | 'fallback';

/**
 * A source asked who supports a company only once the reporting module of the
 * company has changed (D-15). Its empty answer proves nothing.
 */
export function isSupportSource({
  role,
  categories,
}: Pick<CompanyDataProvider, 'role' | 'categories'>): boolean {
  return role === 'auxiliary' && categories.includes('supportPartner');
}

export const DEFAULT_PROVIDER_TIMEOUT_MS = 5000;

/**
 * "No data" and "broken source" are different answers, so both are explicit.
 * Expected failures are returned, not thrown; a rejected promise means a bug.
 */
export type ProviderResponse =
  | {
      status: 'found';
      data: ProviderResult;
      /**
       * As `toISOString` gives it: a string survives JSON in the cache, and the
       * core orders answers by comparing these strings.
       */
      fetchedAt: string;
      /** Supported categories the source could not answer this time. */
      unavailable?: readonly DataCategory[];
      /**
       * Set when the data is a snapshot of an earlier answer, because the source
       * failed this time; `fetchedAt` is then the time of that answer.
       */
      stale?: Pick<ProviderFailure, 'errorClass' | 'reason'>;
      /** Set by the cache, never by a source. */
      cached?: true;
    }
  | { status: 'not_found'; fetchedAt: string; cached?: true }
  /** The source answered, but it is impossible to tell either way. */
  | { status: 'unknown'; fetchedAt: string }
  | ProviderFailure;

export interface FetchOptions {
  /**
   * Carries the deadline and cancellation of one call. A source must stop its
   * work on abort, or a retry runs next to the attempt given up on.
   */
  signal?: AbortSignal;
  /** Ask the source even if a fresh answer is cached. */
  refresh?: boolean;
}

export interface CompanyDataProvider {
  readonly name: string;
  /** Which parts of `ProviderResult` this source is able to fill. */
  readonly categories: readonly DataCategory[];
  /** How long a result is fresh, and how long it may be served if the source fails. */
  readonly ttl: { readonly freshSec: number; readonly staleSec: number };
  readonly role: ProviderRole;
  /** The `primary` source a `fallback` stands in for; only a fallback has it. */
  readonly standsInFor?: string;
  /** Sources with a login may need far more than the default (D-12). */
  readonly timeoutMs?: number;
  /** How many calls may run at once, at least 1; the rest wait in a queue. */
  readonly concurrency?: number;
  /** `code` is an EDRPOU or a FOP tax number, already validated by the caller. */
  fetch(code: string, options?: FetchOptions): Promise<ProviderResponse>;
}

/** DI token for the list of enabled providers: interfaces do not exist at runtime. */
export const COMPANY_PROVIDERS = Symbol('COMPANY_PROVIDERS');
