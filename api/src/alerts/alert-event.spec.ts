import { serviceStartedEvent, transitionEvent } from './alert-event.js';
import type { Transition } from './source-state.js';

const at = new Date('2026-01-01T12:00:00.000Z');
const lastSuccessAt = new Date('2026-01-01T11:00:00.000Z');

const down: Transition = {
  from: 'healthy',
  to: 'down',
  errorClass: 'transient',
  reason: 'timeout',
  failures: 5,
  at,
  lastSuccessAt,
  unhealthySince: at,
};

describe('transitionEvent', () => {
  it.each([
    ['down', 'source.down', 'critical'],
    ['degraded', 'source.degraded', 'warning'],
    ['auth_failed', 'source.auth_failed', 'critical'],
  ] as const)('announces %s as %s', (to, type, severity) => {
    expect(transitionEvent('demo', { ...down, to })).toEqual({
      type,
      severity,
      source: 'demo',
      occurredAt: at,
      message: `demo: ${to} after transient/timeout, 5 in a row`,
      details: {
        reason: 'timeout',
        failures: 5,
        lastSuccessAt: '2026-01-01T11:00:00.000Z',
      },
    });
  });

  it('names incomplete answers, which have no class of error', () => {
    const event = transitionEvent('demo', {
      ...down,
      to: 'degraded',
      errorClass: null,
      reason: 'incomplete',
      failures: 3,
      lastSuccessAt: null,
    });

    expect(event.message).toBe('demo: degraded after incomplete, 3 in a row');
    expect(event.details).toEqual({ reason: 'incomplete', failures: 3 });
  });

  const recovery: Transition = {
    ...down,
    from: 'down',
    to: 'healthy',
    errorClass: null,
    reason: null,
    failures: 0,
    lastSuccessAt: at,
    unhealthySince: new Date(at.getTime() - 90_500),
  };

  it('says how long a recovered source was not healthy', () => {
    expect(transitionEvent('demo', recovery)).toEqual({
      type: 'source.recovered',
      severity: 'info',
      source: 'demo',
      occurredAt: at,
      message: 'demo: recovered after 91 s',
      details: { downtimeSec: 91 },
    });
  });

  it('gives no downtime when its start is unknown', () => {
    const event = transitionEvent('demo', {
      ...recovery,
      unhealthySince: null,
    });

    expect(event.message).toBe('demo: recovered');
    expect(event.details).toEqual({});
  });
});

describe('serviceStartedEvent', () => {
  it('is about no source', () => {
    expect(serviceStartedEvent(at)).toEqual({
      type: 'service.started',
      severity: 'info',
      source: null,
      occurredAt: at,
      message: 'service started',
      details: {},
    });
  });
});
