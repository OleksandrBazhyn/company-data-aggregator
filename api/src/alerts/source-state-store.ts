import type { SourceState, Transition } from './source-state.js';

export interface StoredSource {
  source: string;
  state: SourceState;
  lastSuccessAt: Date | null;
  /** The quiet time before a recovery counts from it, also after a restart. */
  lastFailureAt: Date | null;
}

export interface SourceStateStore {
  load(sources: string[]): Promise<StoredSource[]>;
  /** The state and the transition that led to it are written together. */
  save(current: StoredSource, transition?: Transition): Promise<void>;
}
