import type { KeyValueStore } from './key-value-store.js';

export const DEFAULT_MAX_ENTRIES = 5000;

export interface MemoryStoreOptions {
  maxEntries?: number;
  now?: () => Date;
}

/**
 * Process-local store (D-16) that evicts the least recently used entry when full.
 * Values are kept by reference, not copied.
 */
export class MemoryStore<
  V extends NonNullable<unknown> | null,
> implements KeyValueStore<V> {
  private readonly maxEntries: number;
  private readonly now: () => Date;
  /** A `Map` iterates in insertion order, so its first key is the eviction victim. */
  private readonly entries = new Map<string, { value: V; expiresAt: number }>();

  constructor({
    maxEntries = DEFAULT_MAX_ENTRIES,
    now = () => new Date(),
  }: MemoryStoreOptions = {}) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError('maxEntries must be a positive integer');
    }
    this.maxEntries = maxEntries;
    this.now = now;
  }

  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;

    this.entries.delete(key);
    if (this.now().getTime() >= entry.expiresAt) return undefined;
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: V, ttlMs: number): void {
    this.entries.delete(key);
    // Negated so that NaN is rejected too.
    if (!(ttlMs > 0)) return;

    if (this.entries.size >= this.maxEntries) {
      // Finding expired entries would take a scan, so they wait for their turn.
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
    this.entries.set(key, { value, expiresAt: this.now().getTime() + ttlMs });
  }

  delete(key: string): void {
    this.entries.delete(key);
  }
}
