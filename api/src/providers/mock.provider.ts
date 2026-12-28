import type { CertificateRequest } from '../domain/enrich.js';
import type { Certificate, License, VatInfo } from '../domain/types.js';
import { httpFailure } from './http-failure.js';
import type {
  CompanyDataProvider,
  DataCategory,
  FetchOptions,
  ProviderFailure,
  ProviderResponse,
  ProviderResult,
  ProviderRole,
} from './provider.interface.js';
import {
  type LoginResult,
  SESSION_EXPIRED,
  SessionManager,
} from './session-manager.js';

export const MOCK_FAULTS = [
  'none',
  'slow',
  'server_error',
  'forbidden',
  'empty',
  'expired_session',
] as const;

export type MockFault = (typeof MOCK_FAULTS)[number];

/** The sources of the core, all of them with made-up data. */
export const MOCK_SOURCES = [
  'mock',
  'mock-requests',
  'mock-fallback',
  'mock-partner',
] as const;

const SLOW_DELAY_MS = 30_000;

// What an adapter reports after checking the content of the answer (D-5).
const FAILURES: Record<Exclude<MockFault, 'none' | 'slow'>, ProviderFailure> = {
  server_error: httpFailure(503),
  forbidden: httpFailure(403),
  empty: {
    status: 'failed',
    errorClass: 'bad_content',
    reason: 'parse',
    httpStatus: 200,
  },
  // A source with a session answers 200 with its login page.
  expired_session: {
    status: 'failed',
    errorClass: 'bad_content',
    reason: 'auth',
    httpStatus: 200,
  },
};

export interface MockOptions {
  /** A clock, not a date: the provider lives as long as the application. */
  now?: () => Date;
  /** Fixed delay; by default 200–500 ms, so that the effect of the cache is visible. */
  delayMs?: number;
  /** Breaks the source for every code, reserved ones included. */
  fault?: MockFault;
}

/**
 * What the mock sources share: the delay, the faults and the reserved codes.
 * The data is fictitious and deterministic: the same code gives the same company.
 */
abstract class MockSource implements CompanyDataProvider {
  abstract readonly name: string;
  abstract readonly categories: readonly DataCategory[];
  abstract readonly role: ProviderRole;
  readonly ttl = { freshSec: 600, staleSec: 86400 };

  private readonly now: () => Date;
  private readonly delayMs: number | undefined;
  private readonly fault: MockFault;

  constructor({
    now = () => new Date(),
    delayMs,
    fault = 'none',
  }: MockOptions = {}) {
    this.now = now;
    this.delayMs = delayMs;
    this.fault = fault;
  }

  protected abstract data(
    code: string,
    seed: number,
    now: Date,
  ): ProviderResult;

  async fetch(
    code: string,
    { signal }: FetchOptions = {},
  ): Promise<ProviderResponse> {
    const seed = hash(code);

    const delayMs =
      this.fault === 'slow'
        ? SLOW_DELAY_MS
        : (this.delayMs ?? 200 + (seed % 301));
    // Simplification: any cancellation counts as a timeout.
    if (!(await pause(delayMs, signal))) {
      return { status: 'failed', errorClass: 'transient', reason: 'timeout' };
    }

    if (this.fault !== 'none' && this.fault !== 'slow') {
      return FAILURES[this.fault];
    }

    // Reserved codes to demonstrate the two ways of having no data.
    if (code === '99999999') {
      return { status: 'failed', errorClass: 'transient', reason: 'network' };
    }

    const now = this.now();
    const fetchedAt = now.toISOString();
    if (code === '00000000') return { status: 'not_found', fetchedAt };

    return { status: 'found', fetchedAt, data: this.data(code, seed, now) };
  }
}

export class MockProvider extends MockSource {
  readonly name = 'mock';
  readonly categories: readonly DataCategory[] = [
    'name',
    'licenses',
    'certificates',
    'vat',
  ];
  readonly role = 'primary';

  protected data(code: string, seed: number, now: Date): ProviderResult {
    return {
      name: `Demo-company ${code}`,
      licenses: licenses(code, now),
      certificates: certificates(code, seed, now),
      vat: vat(seed),
    };
  }
}

/**
 * The requests behind the certificates of `MockProvider`, with the contacts.
 * Like the source it stands for, it needs a session; signing in is made up.
 */
export class MockRequestsProvider extends MockSource {
  readonly name = 'mock-requests';
  readonly categories: readonly DataCategory[] = ['certificateRequests'];
  readonly role = 'auxiliary';
  private readonly sessions = new SessionManager<string>({
    name: 'mock-requests',
    login: () => this.signIn(),
  });

  signIn(): Promise<LoginResult<string>> {
    return Promise.resolve({ status: 'signed_in', session: 'mock-session' });
  }

  override fetch(
    code: string,
    options: FetchOptions = {},
  ): Promise<ProviderResponse> {
    return this.sessions.run(async () => {
      const response = await super.fetch(code, options);
      return response === FAILURES.expired_session ? SESSION_EXPIRED : response;
    }, options.signal);
  }

  protected data(code: string, seed: number, now: Date): ProviderResult {
    return {
      certificateRequests: certificates(code, seed, now).map(requestOf),
    };
  }
}

/** Who supports the company, which is not who sold its licenses. */
export class MockPartnerProvider extends MockSource {
  readonly name = 'mock-partner';
  readonly categories: readonly DataCategory[] = ['supportPartner'];
  readonly role = 'auxiliary';

  protected data(): ProviderResult {
    return { supportPartner: 'Demo-support' };
  }
}

/**
 * The certificates of `MockProvider` as another source knows them: without the
 * media and without telling which are revoked.
 */
export class MockFallbackProvider extends MockSource {
  readonly name = 'mock-fallback';
  readonly categories: readonly DataCategory[] = ['certificates'];
  readonly role = 'fallback';
  readonly standsInFor = 'mock';

  protected data(code: string, seed: number, now: Date): ProviderResult {
    return {
      certificates: certificates(code, seed, now).map((known) => {
        const certificate: Certificate = {
          ...known,
          crypt: 'UNKNOWN',
          status: 'UNKNOWN',
        };
        delete certificate.storageType;
        return certificate;
      }),
    };
  }
}

/**
 * Resolves to `false` if cancelled. Built on the global `setTimeout`, which fake
 * timers control, unlike the one of `node:timers/promises`.
 */
function pause(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    const cancel = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

function hash(value: string): number {
  let result = 7;
  for (let i = 0; i < value.length; i += 1) {
    result = (result * 31 + value.charCodeAt(i)) % 1_000_003;
  }
  return result;
}

/** `YYYY-MM-DD` of the day that is `days` away from `from`. */
function day(from: Date, days: number): string {
  const date = new Date(from);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

// `reports` is in both licenses on purpose: the old one has to be deduplicated.
function licenses(code: string, now: Date): License[] {
  return [
    {
      externalId: `${code}-1`,
      type: 'LOCAL',
      dealerName: 'Demo-partner',
      issuedAt: day(now, -400),
      modules: [{ name: 'reports', expiresAt: day(now, -35) }],
    },
    {
      externalId: `${code}-2`,
      type: 'NETWORK',
      dealerName: 'Demo-partner',
      issuedAt: day(now, -35),
      modules: [
        { name: 'reports', expiresAt: day(now, 330) },
        { name: 'payroll', expiresAt: day(now, 30) },
      ],
    },
  ];
}

function certificates(code: string, seed: number, now: Date): Certificate[] {
  const make = (
    index: number,
    endInDays: number,
    status: Certificate['status'] = 'ACTIVE',
  ): Certificate => ({
    serial: `MOCK-${code}-${index}`,
    name: `Тестовий Підписант ${(seed + index) % 100}`,
    type: index % 2 === 0 ? 'Печатка' : 'Підпис',
    storageType: index % 2 === 0 ? 'Файл' : 'Захищений носій',
    crypt: index % 2 === 0 ? 'ENCRYPT' : 'SIGN',
    status,
    startDate: day(now, endInDays - 365),
    endDate: day(now, endInDays),
    ipn: '0000000000',
    adminReg: 'Демо-адміністратор',
    email: `signer${index}@example.com`,
  });

  return [make(1, 200), make(2, 20), make(3, -15), make(4, 100, 'REVOKED')];
}

// Filed a week before the issue, so that answers of different days still match.
function requestOf({ name, type, startDate }: Certificate): CertificateRequest {
  return {
    person: name,
    submittedAt: day(new Date(startDate!), -7),
    keyType: type,
    phone: '+380000000000',
    address: 'вул. Вигадана, 1',
    city: 'Демо-місто',
  };
}

function vat(seed: number): VatInfo {
  return seed % 2 === 0
    ? {
        isPayer: true,
        vatNumber: '000000000000',
        registrationDate: '2020-01-01',
      }
    : { isPayer: false };
}
