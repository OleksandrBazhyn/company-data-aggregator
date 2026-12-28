import {
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import type {
  CompanyDataProvider,
  DataCategory,
  FetchOptions,
  ProviderResponse,
  ProviderRole,
} from './provider.interface.js';

export const DEFAULT_PROBE_INTERVAL_MIN = 60;

/**
 * A verdict soon after a deploy costs nothing: the start has woken the database
 * anyway (D-19).
 */
export const FIRST_PROBE_DELAY_MS = 10_000;

/** A complete answer in which no category has anything. */
function isEmpty(response: ProviderResponse): boolean {
  return (
    response.status === 'found' &&
    !response.unavailable?.length &&
    Object.values(response.data).every(
      (value) => !value || (Array.isArray(value) && value.length === 0),
    )
  );
}

/**
 * The probe code is known to have data, so a source which finds nothing for it
 * is broken, whatever it claims (D-5). It wraps the source itself, under the
 * breaker, so that such an answer never counts as a success.
 */
export class ContentCheck implements CompanyDataProvider {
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
    if (
      code === this.probeCode &&
      (response.status === 'not_found' || isEmpty(response))
    ) {
      return { status: 'failed', errorClass: 'bad_content', reason: 'parse' };
    }
    return response;
  }
}

/** A source as the probes ask it: see `SnapshotProvider.probe`. */
export interface ProbedSource {
  readonly name: string;
  probe(code: string): Promise<ProviderResponse>;
}

/**
 * Asks every source for the probe code at an interval, so that a broken source
 * is seen, and a repaired one recovers, without any traffic. A probe goes past
 * the cache and the snapshots: an answer is only judged, never kept. The code
 * belongs to a real company, so it is never logged.
 */
export class Probes implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(Probes.name);
  private timer: NodeJS.Timeout | undefined;

  private readonly sources: ProbedSource[] = [];

  constructor(
    private readonly code: string | undefined,
    private readonly intervalMs: number,
  ) {}

  add(source: ProbedSource): void {
    this.sources.push(source);
  }

  onApplicationBootstrap(): void {
    const { code } = this;
    if (!code) return;
    this.timer = setTimeout(() => {
      this.timer = setInterval(() => this.probe(code), this.intervalMs);
      this.probe(code);
    }, FIRST_PROBE_DELAY_MS);
  }

  onModuleDestroy(): void {
    // Cancels an interval too.
    clearTimeout(this.timer);
  }

  private probe(code: string): void {
    for (const source of this.sources) {
      // A failed answer is judged by the layers below; a rejection is a bug.
      source.probe(code).catch((error: unknown) => {
        const { name } = error as { name?: string };
        this.logger.error(`Probe of "${source.name}" failed: ${name}`);
      });
    }
  }
}
