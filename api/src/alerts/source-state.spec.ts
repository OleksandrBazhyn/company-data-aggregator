import { httpFailure } from '../providers/http-failure.js';
import type { ProviderResponse } from '../providers/provider.interface.js';
import {
  afterCall,
  afterOpen,
  initialHealth,
  type SourceHealth,
  type Transition,
} from './source-state.js';

const QUIET_MS = 300_000;
const thresholds = {
  recoverySuccesses: 3,
  recoveryQuietMs: QUIET_MS,
  degradedPartials: 3,
};
const at = new Date('2026-01-01T12:00:00.000Z');
const fetchedAt = at.toISOString();

const found: ProviderResponse = { status: 'found', fetchedAt, data: {} };
const notFound: ProviderResponse = { status: 'not_found', fetchedAt };
const unknown: ProviderResponse = { status: 'unknown', fetchedAt };
const partial: ProviderResponse = {
  status: 'found',
  fetchedAt,
  data: {},
  unavailable: ['licenses'],
};
const unavailable = httpFailure(503);
const forbidden = httpFailure(403);
const badKey = httpFailure(401);
const badInput = httpFailure(422);
const garbled = httpFailure(404);

/**
 * `open` stands for the breaker opening on the failure before it, `wait` for
 * time that passes before the next event.
 */
type Event = ProviderResponse | { open: typeof unavailable } | { wait: number };

function run(
  events: Event[],
  start: SourceHealth = initialHealth(),
  from: Date = at,
) {
  let health = start;
  let now = from;
  const transitions: Transition[] = [];
  for (const event of events) {
    if ('wait' in event) {
      now = new Date(now.getTime() + event.wait);
      continue;
    }
    const next =
      'open' in event
        ? afterOpen(health, event.open, now)
        : afterCall(health, event, true, now, thresholds);
    health = next.health;
    if (next.transition) transitions.push(next.transition);
  }
  const path = transitions.map(({ from, to }) => `${from}>${to}`);
  return { health, transitions, path, now };
}

const quiet: Event = { wait: QUIET_MS };
const later = new Date(at.getTime() + QUIET_MS);

const times = <T>(count: number, event: T): T[] => Array<T>(count).fill(event);
const opening: Event = { open: unavailable };

describe('source state', () => {
  it('starts healthy and stays so through answers without data', () => {
    const { health, path } = run([found, notFound, unknown]);

    expect(health.state).toBe('healthy');
    expect(path).toEqual([]);
    expect(health.lastSuccessAt).toEqual(at);
  });

  it('is down once the breaker opens, not on a transient failure', () => {
    expect(run(times(4, unavailable)).path).toEqual([]);

    const { transitions } = run([found, ...times(5, unavailable), opening]);

    expect(transitions).toEqual([
      {
        from: 'healthy',
        to: 'down',
        errorClass: 'transient',
        reason: 'http',
        failures: 5,
        at,
        lastSuccessAt: at,
        unhealthySince: at,
      },
    ]);
  });

  it('is degraded after one answer that fails the content check', () => {
    const { transitions } = run([garbled]);

    expect(transitions).toMatchObject([
      {
        to: 'degraded',
        errorClass: 'bad_content',
        reason: 'http',
        failures: 1,
        lastSuccessAt: null,
      },
    ]);
  });

  it('is degraded after three incomplete answers in a row', () => {
    expect(run([partial, partial, found, partial, partial]).path).toEqual([]);
    expect(run([partial, partial, unavailable, partial]).path).toEqual([]);

    expect(run(times(3, partial)).transitions).toMatchObject([
      { to: 'degraded', errorClass: null, reason: 'incomplete', failures: 3 },
    ]);
  });

  it.each([
    ['blocked', forbidden],
    ['a rejected key', badKey],
  ])('is auth_failed at the first %s answer', (_, refusal) => {
    expect(run([refusal]).path).toEqual(['healthy>auth_failed']);
  });

  it('is not changed by a rejected input, which is about one code', () => {
    expect(run(times(10, badInput)).path).toEqual([]);
    // Nor does it break a run of successes or of incomplete answers.
    expect(run([garbled, quiet, found, found, badInput, found]).path).toEqual([
      'healthy>degraded',
      'degraded>healthy',
    ]);
    expect(run([partial, partial, badInput, partial]).path).toEqual([
      'healthy>degraded',
    ]);
  });

  it.each([
    ['degraded', [garbled]],
    ['down', [unavailable, opening]],
    ['auth_failed', [forbidden]],
  ] as const)('recovers from %s after three successes in a row', (_, into) => {
    const broken = run([...into]).health;

    expect(run([quiet, found, found], broken).path).toEqual([]);
    expect(
      run([quiet, found, notFound, unknown], broken).transitions,
    ).toMatchObject([
      {
        from: broken.state,
        to: 'healthy',
        errorClass: null,
        reason: null,
        failures: 0,
        lastSuccessAt: later,
      },
    ]);
  });

  it('recovers only after a quiet time since the last failure', () => {
    const early = run([garbled, { wait: QUIET_MS - 1 }, found, found, found]);
    expect(early.path).toEqual(['healthy>degraded']);

    // The successes gathered during the quiet time count.
    const after = run([{ wait: 1 }, found], early.health, early.now);

    expect(after.path).toEqual(['degraded>healthy']);
  });

  it('needs the successes even after the quiet time', () => {
    const broken = run([garbled]).health;

    expect(run([quiet, found, found], broken).path).toEqual([]);
  });

  it.each([
    ['a failure', unavailable],
    ['an incomplete answer', partial],
  ])('starts the quiet time again at %s', (_, setback) => {
    const broken = run([garbled]).health;

    const { path } = run(
      [quiet, setback, { wait: QUIET_MS - 1 }, found, found, found],
      broken,
    );

    expect(path).toEqual([]);
  });

  it('does not start the quiet time again at a rejected input', () => {
    const broken = run([garbled]).health;

    const { path } = run([quiet, badInput, found, found, found], broken);

    expect(path).toEqual(['degraded>healthy']);
  });

  it.each([
    ['a failure', unavailable],
    ['an incomplete answer', partial],
  ])('starts the count of successes again after %s', (_, setback) => {
    const broken = run([garbled]).health;

    const begun = [found, found, setback, quiet];
    expect(run([...begun, found, found], broken).path).toEqual([]);
    expect(run([...begun, found, found, found], broken).path).toEqual([
      'degraded>healthy',
    ]);
  });

  it('only gets worse until it recovers, so states do not alternate', () => {
    const { path } = run([
      garbled,
      unavailable,
      opening,
      garbled,
      ...times(3, partial),
      forbidden,
      opening,
      garbled,
      found,
      unavailable,
      opening,
    ]);

    expect(path).toEqual([
      'healthy>degraded',
      'degraded>down',
      'down>auth_failed',
    ]);
  });

  it('reports one change for a source that keeps wavering', () => {
    const flapping = times(20, [found, found, garbled]).flat();
    const trials = times(20, [found, unavailable, opening]).flat();

    expect(run(flapping).path).toEqual(['healthy>degraded']);
    expect(run([unavailable, opening, ...trials]).path).toEqual([
      'healthy>down',
    ]);
  });

  it('gives one pair of changes for rare failures under load', () => {
    // A success every second and a failed content check every minute.
    const minute = [garbled, ...times(59, [{ wait: 1000 }, found]).flat()];
    const load = times(30, [...minute, { wait: 1000 }]).flat();
    const calm = times(QUIET_MS / 1000, [{ wait: 1000 }, found]).flat();

    expect(run([...load, ...calm]).path).toEqual([
      'healthy>degraded',
      'degraded>healthy',
    ]);
  });

  it('keeps the moment the source stopped being healthy until it recovers', () => {
    const { health, transitions } = run([
      garbled,
      { wait: 1000 },
      forbidden,
      quiet,
      found,
      found,
      found,
    ]);

    expect(transitions.map(({ unhealthySince }) => unhealthySince)).toEqual([
      at,
      at,
      at,
    ]);
    expect(health.unhealthySince).toBeNull();
  });

  it('does not count a success that may not prove anything', () => {
    let health = run([unavailable, opening]).health;

    for (let i = 0; i < 3; i += 1) {
      health = afterCall(health, found, false, at, thresholds).health;
    }

    expect(health.state).toBe('down');
    expect(health.lastSuccessAt).toBeNull();
  });
});
