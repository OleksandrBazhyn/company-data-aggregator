import { SourceStateService } from '../src/alerts/source-state.service.js';

/**
 * Suites that break the mock would leave its state in the database, where the
 * next start of the application would find it.
 */
export const memorySourceState = {
  factory: () =>
    new SourceStateService(
      { load: () => Promise.resolve([]), save: () => Promise.resolve() },
      { recoverySuccesses: 3, recoveryQuietMs: 1000, degradedPartials: 3 },
    ),
};
