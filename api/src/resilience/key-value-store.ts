/** `undefined` cannot be stored: `get` uses it to report a miss. */
export interface KeyValueStore<V extends NonNullable<unknown> | null> {
  get(key: string): V | undefined;
  /** A `ttlMs` of zero or less means the value is already expired. */
  set(key: string, value: V, ttlMs: number): void;
  delete(key: string): void;
}
