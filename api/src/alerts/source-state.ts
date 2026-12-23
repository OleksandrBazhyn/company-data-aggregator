import type {
  ProviderFailure,
  ProviderResponse,
} from '../providers/provider.interface.js';

export const SOURCE_STATES = [
  'healthy',
  'degraded',
  'down',
  'auth_failed',
] as const;

export type SourceState = (typeof SOURCE_STATES)[number];

export const DEFAULT_RECOVERY_SUCCESSES = 3;
export const DEFAULT_RECOVERY_QUIET_SEC = 300;
export const DEFAULT_DEGRADED_PARTIALS = 3;

export function isWorse(state: SourceState, than: SourceState): boolean {
  return SOURCE_STATES.indexOf(state) > SOURCE_STATES.indexOf(than);
}

export function worst(a: SourceState, b: SourceState): SourceState {
  return isWorse(b, a) ? b : a;
}

export interface Thresholds {
  /** Successes in a row that make a source healthy again (D-13). */
  recoverySuccesses: number;
  /**
   * How long after the last failed or incomplete answer a source stays
   * unhealthy, so that rare failures under load do not flip it back and forth.
   */
  recoveryQuietMs: number;
  /** Incomplete answers in a row that make a source degraded (D-13). */
  degradedPartials: number;
}

export interface SourceHealth {
  state: SourceState;
  lastSuccessAt: Date | null;
  /** Of the latest failed or incomplete answer; a rejected input is neither. */
  lastFailureAt: Date | null;
  /** Since when the source is not healthy; `null` while it is. */
  unhealthySince: Date | null;
  successes: number;
  failures: number;
  partials: number;
}

export interface Transition {
  from: SourceState;
  to: SourceState;
  /** `null` for a recovery, and for incomplete answers, which are no failures. */
  errorClass: ProviderFailure['errorClass'] | null;
  reason: ProviderFailure['reason'] | 'incomplete' | null;
  /** Answers in a row that were failed, or incomplete. */
  failures: number;
  at: Date;
  lastSuccessAt: Date | null;
  /** When the trouble began which this change is part of, or ends. */
  unhealthySince: Date | null;
}

export interface Change {
  health: SourceHealth;
  transition?: Transition;
}

export function initialHealth(
  state: SourceState = 'healthy',
  lastSuccessAt: Date | null = null,
  lastFailureAt: Date | null = null,
  unhealthySince: Date | null = null,
): SourceHealth {
  return {
    state,
    lastSuccessAt,
    lastFailureAt,
    unhealthySince,
    successes: 0,
    failures: 0,
    partials: 0,
  };
}

/**
 * What the answer of a call that reached the source says about it. A success is
 * `trusted` unless the call is older than the latest opening or closing of the
 * breaker: it may not count towards the recovery then.
 */
export function afterCall(
  health: SourceHealth,
  response: ProviderResponse,
  trusted: boolean,
  at: Date,
  thresholds: Thresholds,
): Change {
  if (response.status === 'failed') {
    const { errorClass, reason } = response;
    const refused =
      errorClass === 'blocked' ||
      (errorClass === 'our_fault' && reason === 'auth');
    // A rejected input is about one code, not about the source.
    if (errorClass === 'our_fault' && !refused) return { health };

    const failed = {
      ...health,
      lastFailureAt: at,
      successes: 0,
      partials: 0,
      failures: health.failures + 1,
    };
    // A transient failure counts through the breaker only.
    if (errorClass === 'transient') return { health: failed };

    return worsen(failed, refused ? 'auth_failed' : 'degraded', {
      errorClass,
      reason,
      failures: failed.failures,
      at,
    });
  }

  if (response.status === 'found' && response.unavailable?.length) {
    const incomplete = {
      ...health,
      lastFailureAt: at,
      successes: 0,
      failures: 0,
      partials: health.partials + 1,
    };
    if (incomplete.partials < thresholds.degradedPartials) {
      return { health: incomplete };
    }
    return worsen(incomplete, 'degraded', {
      errorClass: null,
      reason: 'incomplete',
      failures: incomplete.partials,
      at,
    });
  }

  if (!trusted) return { health };

  const succeeded = {
    ...health,
    lastSuccessAt: at,
    successes: health.successes + 1,
    failures: 0,
    partials: 0,
  };
  const quiet =
    !health.lastFailureAt ||
    at.getTime() - health.lastFailureAt.getTime() >= thresholds.recoveryQuietMs;
  if (
    health.state === 'healthy' ||
    succeeded.successes < thresholds.recoverySuccesses ||
    !quiet
  ) {
    return { health: succeeded };
  }
  return change(succeeded, 'healthy', {
    errorClass: null,
    reason: null,
    failures: 0,
    at,
  });
}

/** The breaker of the source opened on `failure`, or did so again. */
export function afterOpen(
  health: SourceHealth,
  { errorClass, reason }: ProviderFailure,
  at: Date,
): Change {
  return worsen(health, 'down', {
    errorClass,
    reason,
    failures: health.failures,
    at,
  });
}

type Cause = Pick<Transition, 'errorClass' | 'reason' | 'failures' | 'at'>;

/**
 * A state only gets worse, in the order of `SOURCE_STATES`, until the source
 * recovers: going back and forth between two bad states would be noise.
 */
function worsen(health: SourceHealth, to: SourceState, cause: Cause): Change {
  if (!isWorse(to, health.state)) {
    return { health };
  }
  return change(health, to, cause);
}

function change(health: SourceHealth, to: SourceState, cause: Cause): Change {
  const since = health.unhealthySince;
  const unhealthySince =
    to === 'healthy' ? null : health.state === 'healthy' ? cause.at : since;
  return {
    health: { ...health, state: to, unhealthySince },
    transition: {
      from: health.state,
      to,
      ...cause,
      lastSuccessAt: health.lastSuccessAt,
      unhealthySince: to === 'healthy' ? since : unhealthySince,
    },
  };
}
