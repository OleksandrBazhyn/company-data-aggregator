import { DEFAULT_MAX_ENTRIES, MemoryStore } from './memory-store.js';

const MINUTE = 60_000;

function setup(maxEntries?: number) {
  let time = Date.UTC(2026, 0, 1);
  const store = new MemoryStore<string>({
    maxEntries,
    now: () => new Date(time),
  });
  return {
    store,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

describe('MemoryStore', () => {
  it('returns what was stored', () => {
    const { store } = setup();
    store.set('a', 'first', MINUTE);

    expect(store.get('a')).toBe('first');
    expect(store.get('missing')).toBeUndefined();
  });

  it('forgets a deleted key', () => {
    const { store } = setup();
    store.set('a', 'first', MINUTE);
    store.delete('a');

    expect(store.get('a')).toBeUndefined();
  });

  it('expires an entry once its ttl has passed', () => {
    const { store, advance } = setup();
    store.set('a', 'first', MINUTE);

    advance(MINUTE - 1);
    expect(store.get('a')).toBe('first');
    advance(1);
    expect(store.get('a')).toBeUndefined();
  });

  it('does not extend the ttl on read', () => {
    const { store, advance } = setup();
    store.set('a', 'first', MINUTE);

    advance(MINUTE - 1);
    store.get('a');
    advance(1);

    expect(store.get('a')).toBeUndefined();
  });

  it.each([0, -1, Number.NaN])(
    'does not keep a value with ttl %d, nor evict others for it',
    (ttlMs) => {
      const { store } = setup(1);
      store.set('a', 'first', MINUTE);
      store.set('b', 'second', ttlMs);

      expect(store.get('b')).toBeUndefined();
      expect(store.get('a')).toBe('first');
    },
  );

  it('drops the previous value when overwritten with ttl 0', () => {
    const { store } = setup();
    store.set('a', 'first', MINUTE);
    store.set('a', 'second', 0);

    expect(store.get('a')).toBeUndefined();
  });

  it('evicts the oldest entry when full', () => {
    const { store } = setup(2);
    store.set('a', 'first', MINUTE);
    store.set('b', 'second', MINUTE);
    store.set('c', 'third', MINUTE);

    expect(store.get('a')).toBeUndefined();
    expect(store.get('b')).toBe('second');
    expect(store.get('c')).toBe('third');
  });

  it('keeps an entry that was read recently', () => {
    const { store } = setup(2);
    store.set('a', 'first', MINUTE);
    store.set('b', 'second', MINUTE);
    store.get('a');
    store.set('c', 'third', MINUTE);

    expect(store.get('a')).toBe('first');
    expect(store.get('b')).toBeUndefined();
  });

  it('overwrites a key in a full store without evicting others', () => {
    const { store, advance } = setup(2);
    store.set('a', 'first', 3 * MINUTE);
    store.set('b', 'second', MINUTE);
    store.set('b', 'updated', 2 * MINUTE);

    advance(MINUTE);
    expect(store.get('a')).toBe('first');
    expect(store.get('b')).toBe('updated');
  });

  it('treats an overwritten entry as recently used', () => {
    const { store } = setup(2);
    store.set('a', 'first', MINUTE);
    store.set('b', 'second', MINUTE);
    store.set('a', 'updated', MINUTE);
    store.set('c', 'third', MINUTE);

    expect(store.get('a')).toBe('updated');
    expect(store.get('b')).toBeUndefined();
  });

  it('frees the slot of an expired entry that was read', () => {
    const { store, advance } = setup(2);
    store.set('a', 'first', 2 * MINUTE);
    store.set('b', 'second', MINUTE);
    advance(MINUTE);
    store.get('b');
    store.set('c', 'third', MINUTE);

    expect(store.get('a')).toBe('first');
  });

  it('holds only the latest entry when the limit is 1', () => {
    const { store } = setup(1);
    store.set('a', 'first', MINUTE);
    store.set('a', 'updated', MINUTE);
    expect(store.get('a')).toBe('updated');

    store.set('b', 'second', MINUTE);
    expect(store.get('a')).toBeUndefined();
    expect(store.get('b')).toBe('second');
  });

  it('is bounded by default', () => {
    const { store } = setup();
    for (let i = 0; i <= DEFAULT_MAX_ENTRIES; i += 1) {
      store.set(String(i), 'value', MINUTE);
    }

    expect(store.get('0')).toBeUndefined();
    expect(store.get('1')).toBe('value');
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects a limit of %d',
    (maxEntries) => {
      expect(() => new MemoryStore({ maxEntries })).toThrow(RangeError);
    },
  );
});
