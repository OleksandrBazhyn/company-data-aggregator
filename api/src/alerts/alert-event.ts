import type { SourceState, Transition } from './source-state.js';

/** The types and severities of `docs/alerts-contract.md`. */
const TYPES = {
  degraded: { type: 'source.degraded', severity: 'warning' },
  down: { type: 'source.down', severity: 'critical' },
  auth_failed: { type: 'source.auth_failed', severity: 'critical' },
  healthy: { type: 'source.recovered', severity: 'info' },
  started: { type: 'service.started', severity: 'info' },
} as const satisfies Record<SourceState | 'started', object>;

export interface AlertEvent {
  type: (typeof TYPES)[keyof typeof TYPES]['type'];
  severity: (typeof TYPES)[keyof typeof TYPES]['severity'];
  /** `null` for an event about the service itself. */
  source: string | null;
  occurredAt: Date;
  message: string;
  /** Numbers, times and reason codes only: no company codes, no error texts. */
  details: Record<string, string | number>;
}

export function transitionEvent(
  source: string,
  transition: Transition,
): AlertEvent {
  const { to, errorClass, reason, failures, at } = transition;
  const event = { ...TYPES[to], source, occurredAt: at };

  if (to === 'healthy') {
    const since = transition.unhealthySince;
    if (!since) {
      return { ...event, message: `${source}: recovered`, details: {} };
    }
    const downtimeSec = Math.round((at.getTime() - since.getTime()) / 1000);
    return {
      ...event,
      message: `${source}: recovered after ${downtimeSec} s`,
      details: { downtimeSec },
    };
  }

  const cause = errorClass ? `${errorClass}/${reason}` : reason;
  const { lastSuccessAt } = transition;
  return {
    ...event,
    message: `${source}: ${to} after ${cause}, ${failures} in a row`,
    details: {
      reason: reason!,
      failures,
      ...(lastSuccessAt && { lastSuccessAt: lastSuccessAt.toISOString() }),
    },
  };
}

/** Says again that a source is still down, with what was known at first. */
export function reminderEvent(last: AlertEvent, at: Date): AlertEvent {
  const { source, details } = last;
  return {
    ...TYPES.down,
    source,
    occurredAt: at,
    message: `${source}: still down`,
    details,
  };
}

export function serviceStartedEvent(at: Date): AlertEvent {
  return {
    ...TYPES.started,
    source: null,
    occurredAt: at,
    message: 'service started',
    details: {},
  };
}
