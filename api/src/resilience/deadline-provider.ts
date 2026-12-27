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
  SNAPSHOT_READ_TIMEOUT_MS,
} from './snapshot-provider.js';

export const DEFAULT_REQUEST_DEADLINE_MS = 10_000;

/** Lets the outer deadline fire after this one has answered. */
const DEADLINE_SLACK_MS = 500;

/** What may answer for a source that has not (the snapshot layer). */
export interface StandIn {
  standIn(code: string, failure: ProviderFailure): PreparedSnapshot;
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
export class DeadlineProvider implements CompanyDataProvider {
  readonly name: string;
  readonly categories: readonly DataCategory[];
  readonly ttl: CompanyDataProvider['ttl'];
  readonly role: ProviderRole;
  readonly timeoutMs: number;
  readonly concurrency?: number;
  private readonly logger = new Logger(DeadlineProvider.name);

  constructor(
    private readonly provider: CompanyDataProvider,
    private readonly snapshots: StandIn,
    private readonly deadlineMs: number,
  ) {
    this.name = provider.name;
    this.categories = provider.categories;
    this.ttl = provider.ttl;
    this.role = provider.role;
    this.concurrency = provider.concurrency;
    this.timeoutMs = deadlineMs + DEADLINE_SLACK_MS;
  }

  async fetch(
    code: string,
    options: FetchOptions = {},
  ): Promise<ProviderResponse> {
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
      Math.max(0, this.deadlineMs - SNAPSHOT_READ_TIMEOUT_MS),
    );
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<ProviderResponse>((resolve) => {
      timer = setTimeout(() => {
        this.logger.warn(
          `"${this.name}" did not answer within the deadline of the request`,
        );
        resolve(prepared?.take() ?? timeout);
        controller.abort();
      }, this.deadlineMs);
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
