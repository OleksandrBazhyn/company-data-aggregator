import { setTimeout as sleep } from 'node:timers/promises';
import type { Certificate, License, VatInfo } from '../domain/types.js';
import type {
  CompanyDataProvider,
  DataCategory,
  FetchOptions,
  ProviderResponse,
} from './provider.interface.js';

export interface MockOptions {
  /** A clock, not a date: the provider lives as long as the application. */
  now?: () => Date;
  /** Fixed delay; by default 200–500 ms, so that the effect of the cache is visible. */
  delayMs?: number;
}

/** Deterministic fictitious data: the same code always gives the same company. */
export class MockProvider implements CompanyDataProvider {
  readonly name = 'mock';
  readonly categories: readonly DataCategory[] = [
    'name',
    'licenses',
    'certificates',
    'vat',
  ];
  readonly ttl = { freshSec: 600, staleSec: 86400 };
  readonly role = 'primary';

  private readonly now: () => Date;
  private readonly delayMs: number | undefined;

  constructor({ now = () => new Date(), delayMs }: MockOptions = {}) {
    this.now = now;
    this.delayMs = delayMs;
  }

  async fetch(
    code: string,
    { signal }: FetchOptions = {},
  ): Promise<ProviderResponse> {
    const seed = hash(code);

    try {
      await sleep(this.delayMs ?? 200 + (seed % 301), undefined, { signal });
    } catch (error) {
      // Simplification: any cancellation counts as a timeout.
      if (signal?.aborted) {
        return { status: 'failed', errorClass: 'transient', reason: 'timeout' };
      }
      throw error;
    }

    // Reserved codes to demonstrate the two ways of having no data.
    if (code === '99999999') {
      return { status: 'failed', errorClass: 'transient', reason: 'network' };
    }

    const now = this.now();
    const fetchedAt = now.toISOString();
    if (code === '00000000') return { status: 'not_found', fetchedAt };

    return {
      status: 'found',
      fetchedAt,
      data: {
        name: `Demo-company ${code}`,
        licenses: licenses(code, now),
        certificates: certificates(code, seed, now),
        vat: vat(seed),
      },
    };
  }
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
    phone: '+380000000000',
    address: 'вул. Вигадана, 1',
    city: 'Демо-місто',
  });

  return [make(1, 200), make(2, 20), make(3, -15), make(4, 100, 'REVOKED')];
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
