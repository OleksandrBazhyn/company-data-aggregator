import type { AlertEvent } from './alert-event.js';

export interface OutboxRow extends AlertEvent {
  id: string;
  attempts: number;
  /** `null` once the event is delivered or dropped. */
  nextAttemptAt: Date | null;
  claimedUntil: Date | null;
  deliveredAt: Date | null;
  droppedAt: Date | null;
}

export interface OutboxStore {
  /** Neither delivered nor dropped, the oldest first. */
  pending(): Promise<OutboxRow[]>;
  /**
   * Takes a due event which nobody holds, until `until`; `false` if it is not
   * there to take.
   */
  claim(id: string, now: Date, until: Date): Promise<boolean>;
  delivered(id: string, at: Date): Promise<void>;
  failed(id: string, nextAttemptAt: Date): Promise<void>;
  /** Gives up on those which nobody holds; returns how many. */
  drop(ids: string[], at: Date): Promise<number>;
  /**
   * If the source is down, hands the latest event announcing that to `decide` and
   * stores the event it returns. Nothing changes the state of the source, or
   * does the same, in between.
   */
  whileDown(
    source: string,
    decide: (last: OutboxRow | undefined) => AlertEvent | undefined,
  ): Promise<void>;
}
