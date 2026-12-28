import {
  BadGatewayException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { CompanyRecorder } from './company-recorder.js';
import { dedupeLicenses, newCertificates } from '../domain/dedupe.js';
import {
  type CertificateRequest,
  DEFAULT_ENRICHMENT_MAX_AGE_DAYS,
  enrichCertificates,
  issuedBefore,
  readableRequests,
} from '../domain/enrich.js';
import {
  DEFAULT_REPORTING_MODULES,
  REPORTING_MODULES,
  reportingState,
} from '../domain/support.js';
import type { CompanyRecord } from './company-store.js';
import { certificateStatus, expiryStatus, isIsoDay } from '../domain/status.js';
import type {
  Certificate,
  CertificateStatus,
  ExpiryStatus,
  License,
  LicenseModule,
  VatInfo,
} from '../domain/types.js';
import { MetricsService } from '../metrics/metrics.service.js';
import {
  COMPANY_PROVIDERS,
  type CompanyDataProvider,
  type DataCategory,
  DEFAULT_PROVIDER_TIMEOUT_MS,
  type FetchOptions,
  isSupportSource,
  type ProviderErrorClass,
  type ProviderFailureReason,
  type ProviderResponse,
  type ProviderResult,
  type ProviderRole,
} from '../providers/provider.interface.js';
import {
  DEFAULT_REQUEST_DEADLINE_MS,
  type DeadlineFetchOptions,
  type Remembering,
  reserveOf,
} from '../resilience/deadline-provider.js';
import { MemoryStore } from '../resilience/memory-store.js';
import { mayStandIn, type Recalled } from '../resilience/snapshot-provider.js';

/** DI token: how old the stored answer of an auxiliary source may be. */
export const ENRICHMENT_MAX_AGE_MS = Symbol('ENRICHMENT_MAX_AGE_MS');

type ModuleWithStatus = LicenseModule & { status: ExpiryStatus | 'unknown' };

/**
 * Where an answer came from: the source just now, the cache, a snapshot taken
 * before the source failed, or the source with a part of the data missing.
 */
export type Origin = 'live' | 'cache' | 'stale' | 'partial';

export interface SourceState {
  status: ProviderResponse['status'];
  /** Given for `found` and `not_found`, with `fetchedAt`. */
  origin?: Origin;
  /** When the source gave the answer. */
  fetchedAt?: string;
  unavailable?: readonly DataCategory[];
  /** Why there is no data, or why it is stale. */
  errorClass?: ProviderErrorClass;
  error?: ProviderFailureReason;
}

export interface LookupOptions extends Pick<FetchOptions, 'refresh'> {
  /** `false` if the consumer takes no stale data; `true` by default. */
  stale?: boolean;
  /** `false` if partial data is of no use: no fallback source is then asked. */
  fallback?: boolean;
}

export interface CompanyLookup {
  edrpou: string;
  name: string | null;
  /** `null` when not known. */
  supportPartner: string | null;
  vat: VatInfo | null;
  licenses: License[];
  /** Modules of all licenses, one per name, the latest expiry. */
  modules: ModuleWithStatus[];
  certificates: (Omit<Certificate, 'status'> & {
    status: CertificateStatus;
  })[];
  sources: Record<string, SourceState>;
}

interface Answer {
  name: string;
  role: ProviderRole;
  response: ProviderResponse;
}

/** The answer of a source and of its fallback, if that one was asked. */
interface Chain {
  own: Answer;
  spare?: Answer;
}

/** What held when a support source last answered about a company. */
interface Seen {
  /** See `reportingState`; absent while no answer has been had. */
  reporting?: string;
  /** Of that answer. */
  fetchedAt?: string;
  /** A state other than `reporting` seen since, and when it was first seen. */
  changed?: { reporting: string; at: string };
}

/** The 502 of a lookup, which also tells a caller within the service why. */
export class NoDataException extends BadGatewayException {
  constructor(readonly sources: Record<string, SourceState>) {
    super('Data sources could not answer');
  }
}

@Injectable()
export class CompaniesService {
  private readonly logger = new Logger(CompaniesService.name);

  /**
   * By source and company, for as long as an answer may spare a call. In memory
   * only, so after a restart every company is asked about once.
   */
  private readonly seen = new MemoryStore<Seen>();

  constructor(
    @Inject(COMPANY_PROVIDERS)
    private readonly providers: CompanyDataProvider[],
    private readonly metrics: MetricsService,
    private readonly recorder: CompanyRecorder,
    @Inject(ENRICHMENT_MAX_AGE_MS)
    private readonly maxAgeMs = DEFAULT_ENRICHMENT_MAX_AGE_DAYS * 86_400_000,
    @Inject(REPORTING_MODULES)
    private readonly reportingModules = DEFAULT_REPORTING_MODULES,
  ) {}

  async lookup(
    code: string,
    { refresh, stale = true, fallback = true }: LookupOptions = {},
  ): Promise<CompanyLookup> {
    const answers = await this.askAll(code, { refresh, stale, fallback });

    const supports = new Set(
      this.providers.filter(isSupportSource).map(({ name }) => name),
    );
    const sources = Object.fromEntries(
      answers.map(({ name, role, response }) => {
        const state = toSourceState(response, role);
        return [name, supports.has(name) ? onlyPartner(state) : state];
      }),
    );
    // An auxiliary source only adds details, so it says nothing about the company.
    const deciding = answers.filter(({ role }) => role !== 'auxiliary');
    const answered = liveFirst(deciding.filter((a) => a.role !== 'fallback'));
    // Incomplete data comes after all the rest, stale included (FR-11).
    const spare = liveFirst(deciding.filter((a) => a.role === 'fallback'));
    const found = [...answered, ...spare].map(({ data }) => data);

    if (found.length === 0) {
      // Only a unanimous "not found" proves that there is no such company.
      if (
        deciding.length > 0 &&
        deciding.every((a) => a.response.status === 'not_found')
      ) {
        throw new NotFoundException(`Company ${code} not found`);
      }
      throw new NoDataException(sources);
    }

    const now = new Date();
    const licenses = found.flatMap((data) => data.licenses ?? []);
    const name = found.find((data) => data.name)?.name ?? null;
    const own = answered.flatMap(({ data }) => data.certificates ?? []);
    const added = spare.flatMap(({ data }) => data.certificates ?? []);
    const given = [...own, ...newCertificates(added, own)];
    const requests = this.requestsFrom(answers);
    // Enriched apart: the certificates of a fallback must not take requests from
    // the others, which are also what is stored.
    const certificates = [
      ...enrichCertificates(own, requests.all),
      ...enrichCertificates(given, requests.all).slice(own.length),
    ];
    this.record(
      code,
      name,
      answered,
      // What only a stale request tells is not stored as just said.
      requests.fresh.length < requests.all.length
        ? enrichCertificates(own, requests.fresh)
        : certificates,
    );

    return {
      edrpou: code,
      name,
      supportPartner: this.partnerOf(answers),
      vat: found.find((data) => data.vat)?.vat ?? null,
      licenses,
      modules: summarizeModules(
        licenses.flatMap((l) => l.modules),
        now,
      ),
      certificates: certificates.map((c) => ({
        ...c,
        // A malformed date is as good as no date: the status becomes `unknown`.
        status: certificateStatus(
          c.endDate !== null && !isIsoDay(c.endDate)
            ? { ...c, endDate: null }
            : c,
          now,
        ),
      })),
      sources,
    };
  }

  /**
   * Only from a source which declares it: besides requests, the one thing taken
   * from an auxiliary source.
   */
  private partnerOf(answers: readonly Answer[]): string | null {
    const declaring = new Set(
      this.providers
        .filter((p) => p.categories.includes('supportPartner'))
        .map(({ name }) => name),
    );
    const given = liveFirst(answers).find(
      ({ name, data }) => declaring.has(name) && namesPartner(data),
    );
    return given?.data.supportPartner ?? null;
  }

  /**
   * Asks every source, and the fallback of each one which has failed with
   * nothing older to show. An auxiliary source may be spared the call.
   */
  private async askAll(
    code: string,
    options: LookupOptions & { stale: boolean; fallback: boolean },
  ): Promise<Answer[]> {
    const startedAt = performance.now();
    const asked = this.providers.filter(({ role }) => role !== 'fallback');
    const own = new Map(
      asked
        .filter(({ role }) => role !== 'auxiliary')
        .map((p) => [p, this.answer(p, code, options)]),
    );
    const deciding = new Map(
      [...own].map(([provider, answer]) => [
        provider,
        this.askChain(provider, answer, code, options, startedAt),
      ]),
    );
    const listed = listedBy(
      [...deciding]
        .filter(([provider]) => this.givesCertificates(provider))
        .map(([, chain]) => chain),
    );
    // Not the chains: a fallback gives no licenses and must not be waited for.
    const reporting = this.reportingOf(
      [...own]
        .filter(([provider]) => provider.categories.includes('licenses'))
        .map(([, answer]) => answer),
      // Nobody may be waiting for it: data which breaks it breaks the lookup too.
    ).catch(() => undefined);
    const chains: Chain[] = await Promise.all(
      asked.map(
        (p) =>
          deciding.get(p) ??
          (isSupportSource(p)
            ? this.askSupport(p, code, options, startedAt, reporting)
            : this.askAuxiliary(p, code, options, startedAt, listed)),
      ),
    );
    return [
      ...chains.map(({ own }) => own),
      ...chains.flatMap(({ spare }) => spare ?? []),
    ];
  }

  private async askChain(
    provider: CompanyDataProvider,
    answer: Promise<Answer>,
    code: string,
    options: LookupOptions & { stale: boolean; fallback: boolean },
    startedAt: number,
  ): Promise<Chain> {
    const own = await answer;
    const spare = this.spareOf(provider);
    if (
      !options.fallback ||
      !spare ||
      own.response.status !== 'failed' ||
      !mayStandIn(own.response)
    ) {
      return { own };
    }
    const other = await this.answer(spare, code, options, startedAt);
    const response = incomplete(other.response, provider, spare);
    return { own, spare: { ...other, response } };
  }

  private spareOf({
    name,
  }: CompanyDataProvider): CompanyDataProvider | undefined {
    return this.providers.find((p) => p.standsInFor === name);
  }

  private givesCertificates(provider: CompanyDataProvider): boolean {
    return [provider, this.spareOf(provider)].some((p) =>
      p?.categories.includes('certificates'),
    );
  }

  /**
   * Asks an auxiliary source, unless its stored answer already covers every
   * certificate of the lists (D-15). Without such an answer it is asked at once,
   * alongside them. Should the call fail, that answer stands in as stale.
   */
  private async askAuxiliary(
    provider: CompanyDataProvider,
    code: string,
    options: LookupOptions & { stale: boolean },
    startedAt: number,
    listed: Promise<Certificate[] | undefined>,
  ): Promise<Chain> {
    const known = options.refresh
      ? undefined
      : await this.remembered(provider, code, hasRequests);
    if (known) {
      const certificates = await listed;
      // Whether it may still be given: the wait for the lists may have changed it.
      if (
        certificates &&
        issuedBefore(certificates, known.fetchedAt) &&
        known.stands()
      ) {
        return this.spared(provider, known);
      }
    }
    const asked = await this.answer(
      provider,
      code,
      { ...options, stale: true },
      startedAt,
    );
    const response = standingIn(asked.response, known);
    return {
      own: {
        ...asked,
        response: options.stale ? response : refuseStale(response),
      },
    };
  }

  /**
   * Asks a support source, unless the reporting modules are as they were when it
   * last answered (D-15). Not knowing them is not their being the same. With no
   * earlier answer it is asked at once; otherwise the licenses are waited for
   * only while there is still time for the call. After a change, an answer given
   * since it was first seen will do. Should the call fail, the stored answer
   * stands in as stale.
   */
  private async askSupport(
    provider: CompanyDataProvider,
    code: string,
    options: LookupOptions & { stale: boolean },
    startedAt: number,
    reporting: Promise<string | undefined>,
  ): Promise<Chain> {
    const key = `${provider.name}:${code}`;
    const seen = options.refresh ? undefined : this.seen.get(key);
    let { refresh } = options;
    if (seen) {
      const now = await atMost(timeToSpare(provider, startedAt), reporting);
      if (now !== undefined && now === seen.reporting) {
        const known = await this.remembered(provider, code, namesPartner);
        // The store may hold an older answer, if the write of the last failed.
        if (known && known.fetchedAt >= seen.fetchedAt! && known.stands()) {
          return this.spared(provider, known);
        }
      } else if (now !== undefined) {
        const again = seen.changed?.reporting === now;
        const at = again ? seen.changed!.at : new Date().toISOString();
        // Such as of a call which outlived the deadline of its request.
        const since = again
          ? await this.answeredSince(provider, code, at)
          : undefined;
        if (since) {
          const { fetchedAt } = since;
          this.seen.set(key, { reporting: now, fetchedAt }, this.maxAgeMs);
          return this.spared(provider, since);
        }
        const changed = { reporting: now, at };
        this.seen.set(key, { ...seen, changed }, this.maxAgeMs);
        // A cached answer may be from before the change.
        refresh = true;
      }
    }
    const askedAt = new Date().toISOString();
    const asked = await this.answer(
      provider,
      code,
      { refresh, stale: true },
      startedAt,
    );
    let { response } = asked;
    if (response.status === 'failed' && mayStandIn(response)) {
      // Read only now, so that a lookup which gets an answer reads nothing.
      response = standingIn(
        response,
        await this.stored(provider, code, namesPartner),
      );
    }
    const live =
      asked.response.status === 'found' &&
      !asked.response.cached &&
      !asked.response.stale
        ? asked.response
        : undefined;
    // Read again: another lookup of the company may have written it meanwhile.
    if (live || !this.seen.get(key)) {
      const now = await reporting;
      if (now !== undefined) {
        this.seen.set(
          key,
          live
            ? { reporting: now, fetchedAt: live.fetchedAt }
            : // So that an answer which comes late, to the cache, is accepted.
              { changed: { reporting: now, at: askedAt } },
          this.maxAgeMs,
        );
      }
    }
    return {
      own: {
        ...asked,
        response: options.stale ? response : refuseStale(response),
      },
    };
  }

  /** A cached or stored answer of a source, given no earlier than `at`. */
  private async answeredSince(
    provider: CompanyDataProvider,
    code: string,
    at: string,
  ): Promise<{ data: ProviderResult; fetchedAt: string } | undefined> {
    const cached = remembers(provider) ? provider.peek(code) : undefined;
    if (
      cached?.status === 'found' &&
      !cached.stale &&
      cached.fetchedAt >= at &&
      namesPartner(cached.data)
    ) {
      return cached;
    }
    const known = await this.stored(provider, code, namesPartner);
    return known && known.fetchedAt >= at && known.stands() ? known : undefined;
  }

  /** The reporting modules as the licenses sources give them now, if all do. */
  private async reportingOf(
    answers: readonly Promise<Answer>[],
  ): Promise<string | undefined> {
    const licenses = (await Promise.all(answers)).map(({ response }) => {
      if (response.status === 'not_found') return [];
      return response.status === 'found' &&
        !response.stale &&
        !response.unavailable?.includes('licenses')
        ? response.data.licenses
        : undefined;
    });
    return licenses.length && licenses.every((list) => list !== undefined)
      ? reportingState(licenses.flat(), this.reportingModules)
      : undefined;
  }

  /** The stored answer given in place of a call. */
  private spared(
    { name, role }: CompanyDataProvider,
    { data, fetchedAt }: { data: ProviderResult; fetchedAt: string },
  ): Chain {
    this.metrics.cacheLookup(name, 'hit');
    return {
      own: {
        name,
        role,
        response: { status: 'found', data, fetchedAt, cached: true },
      },
    };
  }

  /** The stored answer of a source, if it may spare a call to it. */
  private async remembered(
    provider: CompanyDataProvider,
    code: string,
    tells: (data: ProviderResult) => boolean,
  ): Promise<Recalled | undefined> {
    // A cached answer costs no call, and a read would wake the database (D-19).
    if (!remembers(provider) || provider.peek(code)) return undefined;
    return this.stored(provider, code, tells);
  }

  /** The stored answer of a source, if it is not too old and tells anything. */
  private async stored(
    provider: CompanyDataProvider,
    code: string,
    tells: (data: ProviderResult) => boolean,
  ): Promise<Recalled | undefined> {
    if (!remembers(provider)) return undefined;
    const known = await provider.recall(code);
    if (!known || Date.now() - Date.parse(known.fetchedAt) > this.maxAgeMs) {
      return undefined;
    }
    return tells(known.data) ? known : undefined;
  }

  private async answer(
    provider: CompanyDataProvider,
    code: string,
    { refresh, stale }: LookupOptions & { stale: boolean },
    startedAt?: number,
  ): Promise<Answer> {
    const response = await this.ask(provider, code, { refresh, startedAt });
    // A refresh does not look into the cache.
    if (!refresh) {
      const hit = 'cached' in response && response.cached;
      this.metrics.cacheLookup(provider.name, hit ? 'hit' : 'miss');
    }
    return {
      name: provider.name,
      role: provider.role,
      response: stale ? response : refuseStale(response),
    };
  }

  /**
   * Keeps what the sources have just said: a cached or a stale answer is nothing
   * new, and would only wake the database (D-19). `certificates` are those of
   * all answers, enriched, in the order of the answers. A source which gives a
   * name is recorded with the one of the response, so that the stored name does
   * not change with whichever source was asked this time.
   */
  private record(
    code: string,
    name: string | null,
    answered: ReturnType<typeof liveFirst>,
    certificates: readonly Certificate[],
  ): void {
    let next = 0;
    for (const { name: source, data, ...answer } of answered) {
      const own = data.certificates;
      const enriched = own && certificates.slice(next, (next += own.length));
      if (answer.cached || answer.stale) continue;

      const said: CompanyRecord['data'] = {
        name: data.name ? (name ?? undefined) : undefined,
        licenses: data.licenses,
        certificates: enriched,
        vat: data.vat,
      };
      for (const category of Object.keys(said) as (keyof typeof said)[]) {
        if (
          said[category] === undefined ||
          answer.unavailable?.includes(category)
        ) {
          delete said[category];
        }
      }
      this.recorder.record({
        code,
        source,
        fetchedAt: answer.fetchedAt,
        data: said,
      });
    }
  }

  /**
   * Broken requests must not fail the lookup, and their content is not logged.
   * `fresh` leaves out the requests of stale answers.
   */
  private requestsFrom(
    answers: readonly { name: string; response: ProviderResponse }[],
  ): { all: CertificateRequest[]; fresh: CertificateRequest[] } {
    const fresh: CertificateRequest[] = [];
    // The order matters: a live request is preferred to a stale one.
    const all = liveFirst(answers).flatMap(({ name, data, stale }) => {
      const given: unknown = data.certificateRequests ?? [];
      const list: unknown[] = Array.isArray(given) ? given : [given];
      const readable = readableRequests(list);
      if (readable.length < list.length) {
        this.logger.warn(
          `Provider "${name}" gave ${list.length - readable.length} unreadable certificate requests`,
        );
      }
      if (!stale) fresh.push(...readable);
      return readable;
    });
    return { all, fresh };
  }

  /** Never rejects: one broken source must not fail the whole lookup. */
  private async ask(
    provider: CompanyDataProvider,
    code: string,
    options: Omit<DeadlineFetchOptions, 'signal'>,
  ): Promise<ProviderResponse> {
    // The signal only asks the provider to stop, so the race enforces the deadline.
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<ProviderResponse>((resolve) => {
      timer = setTimeout(() => {
        resolve({
          status: 'failed',
          errorClass: 'transient',
          reason: 'timeout',
        });
        controller.abort();
      }, provider.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS);
    });

    try {
      return await Promise.race([
        provider.fetch(code, { ...options, signal: controller.signal }),
        deadline,
      ]);
    } catch (error) {
      // A rejection is a bug in the provider. None of the reasons describes
      // that exactly; `parse` (we could not process the answer) is the closest.
      this.logger.error(`Provider "${provider.name}" rejected`, error);
      return { status: 'failed', errorClass: 'bad_content', reason: 'parse' };
    } finally {
      clearTimeout(timer);
    }
  }
}

function remembers(provider: CompanyDataProvider): provider is Remembering {
  return 'recall' in provider && 'peek' in provider;
}

/** An empty answer may be a broken one, so it spares nothing. */
function hasRequests(data: ProviderResult): boolean {
  const requests: unknown = data.certificateRequests;
  return Array.isArray(requests) && readableRequests(requests).length > 0;
}

function namesPartner(data: ProviderResult): boolean {
  const partner: unknown = data.supportPartner;
  return typeof partner === 'string' && partner.trim() !== '';
}

/** How long a call may be put off with the reserve of its deadline still left. */
function timeToSpare(provider: CompanyDataProvider, startedAt: number): number {
  const deadlineMs =
    (remembers(provider) ? provider.deadlineMs : undefined) ??
    DEFAULT_REQUEST_DEADLINE_MS;
  const elapsed = performance.now() - startedAt;
  return Math.max(0, deadlineMs - reserveOf(deadlineMs) - elapsed);
}

/** The result of `work`, or `undefined` if it takes longer than `ms`. */
async function atMost<T>(ms: number, work: Promise<T>): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Says of a support source that only the partner is in doubt, unless it has just
 * given it, so that its trouble casts no doubt on the rest of the answer.
 */
function onlyPartner(state: SourceState): SourceState {
  return state.status === 'found' && state.origin !== 'stale'
    ? state
    : { ...state, unavailable: ['supportPartner'] };
}

/** The certificates of the chains; `undefined` if none of them gave a list. */
async function listedBy(
  chains: readonly Promise<Chain>[],
): Promise<Certificate[] | undefined> {
  const answers = (await Promise.all(chains)).flatMap(({ own, spare }) =>
    spare ? [own, spare] : [own],
  );
  const found = answers.flatMap(({ response }) =>
    response.status === 'found' ? [response] : [],
  );
  return found.some((r) => !r.unavailable?.includes('certificates'))
    ? found.flatMap(({ data }) => data.certificates ?? [])
    : undefined;
}

/** The failure of a call, unless what is remembered may be given instead (D-10). */
function standingIn(
  response: ProviderResponse,
  known: Recalled | undefined,
): ProviderResponse {
  if (
    response.status !== 'failed' ||
    !mayStandIn(response) ||
    !known?.stands()
  ) {
    return response;
  }
  const { errorClass, reason } = response;
  const { data, fetchedAt } = known;
  return {
    status: 'found',
    data,
    fetchedAt,
    stale: { errorClass, reason },
  };
}

/** Marks what the answer of a fallback is without, of what its source gives. */
function incomplete(
  response: ProviderResponse,
  of: CompanyDataProvider,
  by: CompanyDataProvider,
): ProviderResponse {
  if (response.status !== 'found') return response;
  return {
    ...response,
    unavailable: [
      ...new Set([
        ...(response.unavailable ?? []),
        ...of.categories.filter((c) => !by.categories.includes(c)),
      ]),
    ],
  };
}

/** What the sources found, live data first: it wins over stale data. */
function liveFirst(
  answers: readonly { name: string; response: ProviderResponse }[],
): (Extract<ProviderResponse, { status: 'found' }> & { name: string })[] {
  return answers
    .flatMap(({ name, response }) =>
      response.status === 'found' ? [{ name, ...response }] : [],
    )
    .sort((a, b) => Number(Boolean(a.stale)) - Number(Boolean(b.stale)));
}

function summarizeModules(
  modules: readonly LicenseModule[],
  now: Date,
): ModuleWithStatus[] {
  // Dates are compared as strings, so a malformed one could beat a valid one.
  const valid = dedupeLicenses(modules.filter((m) => isIsoDay(m.expiresAt)));
  const known = new Set(valid.map((m) => m.name));
  const malformed = dedupeLicenses(
    modules.filter((m) => !isIsoDay(m.expiresAt) && !known.has(m.name)),
  );

  return [
    ...valid.map((m) => ({ ...m, status: expiryStatus(m.expiresAt, now) })),
    ...malformed.map((m) => ({ ...m, status: 'unknown' as const })),
  ];
}

// Done here, not in the shared call: other clients may take the same answer.
function refuseStale(response: ProviderResponse): ProviderResponse {
  return response.status === 'found' && response.stale
    ? { status: 'failed', ...response.stale }
    : response;
}

function toSourceState(
  response: ProviderResponse,
  role: ProviderRole,
): SourceState {
  switch (response.status) {
    case 'failed':
      return {
        status: 'failed',
        errorClass: response.errorClass,
        error: response.reason,
      };
    case 'found': {
      const { status, fetchedAt, stale, unavailable, cached } = response;
      if (stale) {
        return {
          status,
          origin: 'stale',
          fetchedAt,
          errorClass: stale.errorClass,
          error: stale.reason,
        };
      }
      // Whatever a fallback gives is a part of what the source would give.
      if (role === 'fallback' || unavailable?.length) {
        return {
          status,
          origin: 'partial',
          fetchedAt,
          ...(unavailable?.length && { unavailable }),
        };
      }
      return { status, origin: cached ? 'cache' : 'live', fetchedAt };
    }
    case 'not_found':
      return {
        status: response.status,
        origin: response.cached ? 'cache' : 'live',
        fetchedAt: response.fetchedAt,
      };
    default:
      return { status: response.status };
  }
}
