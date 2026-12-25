import type { ProviderResult } from '../providers/provider.interface.js';

/** What one live answer of a source says about a company. */
export interface CompanyRecord {
  code: string;
  source: string;
  /** ISO 8601, when the source gave the answer. */
  fetchedAt: string;
  /** Only the categories the source could answer. */
  data: Pick<ProviderResult, 'name' | 'certificates' | 'licenses' | 'vat'>;
}

/**
 * The normalized copy of what the sources have said (FR-16). Saving only adds
 * and updates: a missing or empty value keeps what is stored.
 */
export interface CompanyStore {
  save(record: CompanyRecord): Promise<void>;
}
