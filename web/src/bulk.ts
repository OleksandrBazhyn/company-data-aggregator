// The answers of `/bulk`, as far as the page shows them.

import {
  type Category,
  flag,
  isCompanyCode,
  isObject,
  list,
  type Module,
  object,
  optional,
  text,
} from './company.js';

export const MAX_BULK_CODES = 500;

export const CERTIFICATE_STATUSES = [
  'active',
  'expiring',
  'expired',
  'revoked',
  'blocked',
  'unknown',
] as const;

export interface BulkSummary {
  name: string | null;
  vatPayer: boolean | null;
  certificates: Record<(typeof CERTIFICATE_STATUSES)[number], number>;
  nearestExpiry: string | null;
  modules: (Module & { status: string })[];
  dealers: string[];
  supportPartner?: string | null;
}

export interface BulkProblem {
  source?: string;
  problem: string;
  errorClass?: string;
  error?: string;
  unavailable?: Category[];
}

export interface BulkResult {
  code: string;
  outcome: 'ok' | 'not_found' | 'failed';
  summary?: BulkSummary;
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

const number = (value: unknown) => typeof value === 'number';

const jobFields = {
  id: text,
  total: number,
  done: number,
  state: (value: unknown) => value === 'running' || value === 'finished',
};

const summary = object({
  name: optional(text),
  vatPayer: optional(flag),
  certificates: object(
    Object.fromEntries(CERTIFICATE_STATUSES.map((s) => [s, number])),
  ),
  nearestExpiry: optional(text),
  modules: list(object({ name: text, expiresAt: text, status: text })),
  dealers: list(text),
  supportPartner: optional(text),
});

const problems = optional(
  list(
    object({
      source: optional(text),
      problem: text,
      errorClass: optional(text),
      error: optional(text),
      unavailable: optional(list(text)),
    }),
  ),
);

const result = (value: unknown) =>
  isObject(value) &&
  text(value.code) &&
  problems(value.problems) &&
  (value.outcome === 'ok'
    ? summary(value.summary)
    : value.outcome === 'not_found' || value.outcome === 'failed');

export function asJobs(value: unknown): BulkJob[] {
  if (!list(object(jobFields))(value)) {
    throw new Error('The API gave no bulk jobs');
  }
  return value as BulkJob[];
}

export function asProgress(value: unknown, id: string): BulkProgress {
  const progress = object({ ...jobFields, results: list(result) });
  if (!progress(value) || (value as BulkProgress).id !== id) {
    throw new Error('The API gave no bulk job');
  }
  return value as BulkProgress;
}

/** Codes as typed or pasted, each once, and the items which are none. */
export function parseCodes(input: string): {
  codes: string[];
  invalid: string[];
} {
  const items = [...new Set(input.split(/[\s,;]+/).filter(Boolean))];
  return {
    codes: items.filter(isCompanyCode),
    invalid: items.filter((item) => !isCompanyCode(item)),
  };
}
