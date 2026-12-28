import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import { CompanyRecorder } from '../companies/company-recorder.js';
import {
  CompaniesService,
  type CompanyLookup,
  NoDataException,
  type SourceState,
} from '../companies/companies.service.js';
import type { CertificateStatus } from '../domain/types.js';
import {
  COMPANY_PROVIDERS,
  type CompanyDataProvider,
} from '../providers/provider.interface.js';
import { DEFAULT_PROVIDER_CONCURRENCY } from '../resilience/limit-provider.js';

/**
 * Lookups of all jobs together running at once, at most. Fewer when a source
 * takes less than twice as many calls: half of them are left to single searches.
 */
export const MAX_BULK_CONCURRENCY = 2;

/** Jobs kept in memory, running and finished. */
export const MAX_BULK_JOBS = 20;

/** How long the results of a finished job are kept. */
export const BULK_JOB_TTL_MS = 60 * 60 * 1000;

export interface BulkSummary {
  name: string | null;
  vatPayer: boolean | null;
  certificates: Record<CertificateStatus, number>;
  /** The nearest end among the certificates which are still usable. */
  nearestExpiry: string | null;
  modules: CompanyLookup['modules'];
  dealers: string[];
  supportPartner: string | null;
}

export interface BulkProblem {
  /** Absent for a fault of the service itself. */
  source?: string;
  problem: 'stale' | 'partial' | 'unknown' | 'failed' | 'internal';
  errorClass?: SourceState['errorClass'];
  error?: SourceState['error'];
  unavailable?: SourceState['unavailable'];
}

export interface BulkResult {
  code: string;
  outcome: 'ok' | 'not_found' | 'failed';
  /** Given when `ok`. */
  summary?: BulkSummary;
  /**
   * Given when `failed`; when `ok`, only for auxiliary sources, without which
   * the contacts of certificates or the support partner may be missing or old.
   */
  problems?: BulkProblem[];
}

export interface BulkJob {
  id: string;
  total: number;
  done: number;
  state: 'running' | 'finished';
}

export interface BulkProgress extends BulkJob {
  results: BulkResult[];
}

interface Job {
  id: string;
  owner: string;
  codes: readonly string[];
  /** By the position of the code; a hole until its lookup ends. */
  results: (BulkResult | undefined)[];
  /** The position of the next code to look up. */
  next: number;
  done: number;
  /** Set when the job is finished, as is `finished`. */
  expiry?: NodeJS.Timeout;
  /** The place of the job in the order of finishing. */
  finished?: number;
}

/**
 * Looks up lists of companies behind the requests which gave them. The jobs live
 * in the memory of this instance (D-20): a restart loses them.
 */
@Injectable()
export class BulkService implements OnModuleDestroy {
  private readonly logger = new Logger(BulkService.name);
  private readonly jobs = new Map<string, Job>();
  /** Jobs with codes left to ask, the one whose turn it is first. */
  private readonly queue = new Set<Job>();
  private running = 0;
  private stopped = false;
  private finishes = 0;
  private readonly concurrency: number;
  private readonly auxiliary: ReadonlySet<string>;

  constructor(
    private readonly companies: CompaniesService,
    @Inject(COMPANY_PROVIDERS) providers: CompanyDataProvider[],
    private readonly recorder: CompanyRecorder,
  ) {
    // No fallback is asked here: partial data would count as a failure anyway.
    const shares = providers
      .filter((p) => p.role !== 'fallback')
      .map((p) =>
        Math.floor((p.concurrency ?? DEFAULT_PROVIDER_CONCURRENCY) / 2),
      );
    this.concurrency = Math.max(1, Math.min(MAX_BULK_CONCURRENCY, ...shares));
    this.auxiliary = new Set(
      providers.flatMap((p) => (p.role === 'auxiliary' ? [p.name] : [])),
    );
  }

  /** The kept jobs of a user, the newest first. */
  list(owner: string): BulkJob[] {
    return [...this.jobs.values()]
      .filter((job) => job.owner === owner)
      .map(stateOf)
      .reverse();
  }

  /** `codes` are valid and unique. */
  create(
    owner: string,
    codes: readonly string[],
  ): { id: string; total: number } {
    if (this.stopped) {
      throw new ServiceUnavailableException('The service is shutting down');
    }
    const kept = [...this.jobs.values()];
    if (kept.some((job) => job.owner === owner && !job.expiry)) {
      throw new ConflictException('A bulk search of yours is still running');
    }
    if (kept.length >= MAX_BULK_JOBS) {
      const finished = kept
        .filter((job) => job.expiry)
        .sort((a, b) => a.finished! - b.finished!);
      const oldest = finished.find((job) => job.owner === owner) ?? finished[0];
      if (!oldest) {
        throw new ServiceUnavailableException(
          'Too many bulk searches are running, try again later',
        );
      }
      this.forget(oldest);
    }

    const job: Job = {
      id: randomUUID(),
      owner,
      codes,
      results: Array<undefined>(codes.length),
      next: 0,
      done: 0,
    };
    this.jobs.set(job.id, job);
    this.queue.add(job);
    this.fill();
    return { id: job.id, total: codes.length };
  }

  get(owner: string, id: string): BulkProgress {
    const job = this.find(owner, id);
    return {
      ...stateOf(job),
      // `filter` also skips the holes.
      results: job.results.filter((result) => result !== undefined),
    };
  }

  /** Lookups already asked end on their own, and their answers are dropped. */
  cancel(owner: string, id: string): void {
    this.forget(this.find(owner, id));
  }

  // Ahead of the other shutdown hooks. Lookups under way are not waited for.
  onModuleDestroy(): void {
    this.stopped = true;
    for (const job of this.jobs.values()) this.forget(job);
  }

  private find(owner: string, id: string): Job {
    const job = this.jobs.get(id);
    // The same answer for a job of somebody else: it is not to be found out.
    if (!job || job.owner !== owner) {
      throw new NotFoundException('No such bulk search');
    }
    return job;
  }

  private forget(job: Job): void {
    clearTimeout(job.expiry);
    this.queue.delete(job);
    this.jobs.delete(job.id);
  }

  /** Starts lookups while there is a place for them, one job after another. */
  private fill(): void {
    for (const job of this.queue) {
      if (this.running >= this.concurrency) return;
      const position = job.next++;
      // To the end of the queue, which this loop will reach again.
      this.queue.delete(job);
      if (job.next < job.codes.length) this.queue.add(job);
      this.running += 1;
      void this.check(job, position);
    }
  }

  /** Never rejects. */
  private async check(job: Job, position: number): Promise<void> {
    // Cached answers need no I/O, and a list of them would hold the event loop.
    await new Promise((resolve) => setImmediate(resolve));
    await this.recorder.room();
    // Cancelled or shut down meanwhile: the job is not in the map any more.
    if (this.jobs.has(job.id)) {
      job.results[position] = await this.resultOf(job.codes[position]);
      job.done += 1;
    }
    this.running -= 1;
    // A job cancelled during the lookup must not leave a timer behind.
    if (job.done === job.codes.length && this.jobs.has(job.id)) {
      job.finished = ++this.finishes;
      job.expiry = setTimeout(() => this.forget(job), BULK_JOB_TTL_MS);
      job.expiry.unref();
    }
    this.fill();
  }

  private async resultOf(code: string): Promise<BulkResult> {
    try {
      const company = await this.companies.lookup(code, { fallback: false });
      const problems = problemsOf(company.sources);
      // An auxiliary source only adds details, so the row is still of use.
      if (problems.some(({ source }) => !this.auxiliary.has(source!))) {
        return { code, outcome: 'failed', problems };
      }
      return {
        code,
        outcome: 'ok',
        summary: summarize(company),
        ...(problems.length && { problems }),
      };
    } catch (error) {
      if (error instanceof NotFoundException) {
        return { code, outcome: 'not_found' };
      }
      if (error instanceof NoDataException) {
        return { code, outcome: 'failed', problems: problemsOf(error.sources) };
      }
      // Without the message, which may quote the code.
      const { name } = error as { name?: string };
      this.logger.error(`A lookup of a bulk search threw: ${name}`);
      return { code, outcome: 'failed', problems: [{ problem: 'internal' }] };
    }
  }
}

function stateOf(job: Job): BulkJob {
  return {
    id: job.id,
    total: job.codes.length,
    done: job.done,
    state: job.expiry ? 'finished' : 'running',
  };
}

/** Old and incomplete data count as a failure here (FR-7). */
function problemsOf(sources: Record<string, SourceState>): BulkProblem[] {
  return Object.entries(sources).flatMap(([source, state]) => {
    const { status, origin, errorClass, error, unavailable } = state;
    const problem =
      status === 'failed' || status === 'unknown'
        ? status
        : origin === 'stale' || origin === 'partial'
          ? origin
          : undefined;
    if (!problem) return [];
    return [
      {
        source,
        problem,
        ...(errorClass && { errorClass, error }),
        ...(unavailable && { unavailable }),
      },
    ];
  });
}

function summarize(company: CompanyLookup): BulkSummary {
  const certificates: BulkSummary['certificates'] = {
    active: 0,
    expiring: 0,
    expired: 0,
    revoked: 0,
    blocked: 0,
    unknown: 0,
  };
  let nearestExpiry: string | null = null;
  for (const { status, endDate } of company.certificates) {
    certificates[status] += 1;
    // These statuses are given only for a valid date, and such dates sort.
    if (
      (status === 'active' || status === 'expiring') &&
      endDate !== null &&
      (nearestExpiry === null || endDate < nearestExpiry)
    ) {
      nearestExpiry = endDate;
    }
  }
  return {
    name: company.name,
    vatPayer: company.vat?.isPayer ?? null,
    certificates,
    nearestExpiry,
    modules: company.modules,
    dealers: [...new Set(company.licenses.flatMap((l) => l.dealerName ?? []))],
    // Old data are not shown as the value here (FR-7).
    supportPartner: Object.values(company.sources).some(
      ({ origin, unavailable }) =>
        origin === 'stale' && unavailable?.includes('supportPartner'),
    )
      ? null
      : company.supportPartner,
  };
}
