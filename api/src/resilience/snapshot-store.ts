import type { ProviderResult } from '../providers/provider.interface.js';

/** The last complete answer of a source for one company. */
export interface Snapshot {
  data: ProviderResult;
  /** ISO 8601, when the source gave it. */
  fetchedAt: string;
}

/** Unlike the cache, it has to survive a restart (D-4, FR-15). */
export interface SnapshotStore {
  load(provider: string, code: string): Promise<Snapshot | undefined>;
  save(provider: string, code: string, snapshot: Snapshot): Promise<void>;
  delete(provider: string, code: string): Promise<void>;
}
