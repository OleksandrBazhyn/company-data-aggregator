import {
  type CompanyDataProvider,
  type DataCategory,
  DEFAULT_PROVIDER_TIMEOUT_MS,
  type FetchOptions,
  type ProviderResponse,
  type ProviderRole,
} from '../providers/provider.interface.js';

/** A provider that may be able to answer without a call to the source. */
type Source = CompanyDataProvider & {
  peek?(code: string): ProviderResponse | undefined;
};

interface Flight {
  answer: Promise<ProviderResponse>;
  refresh: boolean;
}

/**
 * Makes identical parallel requests share one call (D-3, FR-14). The call
 * belongs to no client: each one only stops waiting on its own signal (D-12).
 */
export class SingleFlightProvider implements CompanyDataProvider {
  readonly name: string;
  readonly categories: readonly DataCategory[];
  readonly ttl: CompanyDataProvider['ttl'];
  readonly role: ProviderRole;
  readonly standsInFor?: string;
  readonly timeoutMs?: number;
  readonly concurrency?: number;
  /** The call a new request may join, by company code. */
  private readonly flights = new Map<string, Flight>();

  constructor(private readonly provider: Source) {
    this.name = provider.name;
    this.categories = provider.categories;
    this.ttl = provider.ttl;
    this.role = provider.role;
    this.standsInFor = provider.standsInFor;
    this.concurrency = provider.concurrency;
    this.timeoutMs = provider.timeoutMs;
  }

  /** The fresh answer, if there is one, without a call to the source. */
  peek(code: string): ProviderResponse | undefined {
    return this.provider.peek?.(code);
  }

  async fetch(
    code: string,
    { signal, refresh = false }: FetchOptions = {},
  ): Promise<ProviderResponse> {
    // A fresh answer must not wait for a refresh that is in progress.
    const known = refresh ? undefined : this.peek(code);
    if (known) return known;

    let flight = this.flights.get(code);
    // A call that started before a refresh may bring the data it wants replaced.
    if (!flight || (refresh && !flight.refresh)) {
      flight = this.start(code, refresh);
    }
    return structuredClone(await waitFor(flight.answer, signal));
  }

  private start(code: string, refresh: boolean): Flight {
    // Its own deadline: a source that ignores the signal must not block the key.
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<ProviderResponse>((resolve) => {
      timer = setTimeout(() => {
        resolve(timeout());
        controller.abort();
      }, this.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS);
    });

    const answer = Promise.race([
      this.provider.fetch(code, { signal: controller.signal, refresh }),
      deadline,
    ]).finally(() => {
      clearTimeout(timer);
      // A later refresh may have taken the place of this call.
      if (this.flights.get(code) === flight) this.flights.delete(code);
    });
    const flight = { answer, refresh };
    this.flights.set(code, flight);
    return flight;
  }
}

function timeout(): ProviderResponse {
  return { status: 'failed', errorClass: 'transient', reason: 'timeout' };
}

/** Lets one waiter leave on its signal while the shared call goes on. */
function waitFor(
  answer: Promise<ProviderResponse>,
  signal: AbortSignal | undefined,
): Promise<ProviderResponse> {
  if (!signal) return answer;

  return new Promise((resolve, reject) => {
    const leave = () => resolve(timeout());
    if (signal.aborted) leave();
    else signal.addEventListener('abort', leave, { once: true });
    // Attached even for a waiter that left, so a rejection is never unhandled.
    void answer
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', leave));
  });
}
