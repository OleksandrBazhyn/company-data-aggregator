import type { SourceState, Transition } from './source-state.js';

export interface StoredSource {
  source: string;
  state: SourceState;
  lastSuccessAt: Date | null;
  /** The quiet time before a recovery counts from it, also after a restart. */
  lastFailureAt: Date | null;
  unhealthySince: Date | null;
}

export interface RecordedTransition extends Transition {
  /** Of its row in the history and of its event, the same in every attempt. */
  id: string;
}

export interface SourceStateStore {
  load(sources: string[]): Promise<StoredSource[]>;
  /**
   * The state, the transition that led to it and the event announcing it are
   * written together, and only once however often the transition is sent.
   */
  save(current: StoredSource, transition?: RecordedTransition): Promise<void>;
}
