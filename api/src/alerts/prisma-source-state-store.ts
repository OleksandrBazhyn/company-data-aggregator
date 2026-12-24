import type { SourceState as Column } from '../generated/prisma/client.js';
import {
  type PrismaService,
  QUERY_TIMEOUT_MS,
} from '../prisma/prisma.service.js';
import { transitionEvent } from './alert-event.js';
import type { SourceState } from './source-state.js';
import type {
  RecordedTransition,
  SourceStateStore,
  StoredSource,
} from './source-state-store.js';

const COLUMNS: Record<SourceState, Column> = {
  healthy: 'HEALTHY',
  degraded: 'DEGRADED',
  down: 'DOWN',
  auth_failed: 'AUTH_FAILED',
};

export class PrismaSourceStateStore implements SourceStateStore {
  constructor(
    private readonly prisma: PrismaService,
    /** Called once an event is in the outbox. */
    private readonly onEvent: () => void = () => {},
  ) {}

  async load(sources: string[]): Promise<StoredSource[]> {
    const rows = await this.prisma.sourceStatus.findMany({
      where: { source: { in: sources } },
    });
    return rows.map((row) => ({
      ...row,
      state: row.state.toLowerCase() as SourceState,
    }));
  }

  async save(
    current: StoredSource,
    transition?: RecordedTransition,
  ): Promise<void> {
    const { source } = current;
    // A time is only ever replaced by a later one. None means that the stored one
    // could not be read, and `undefined` leaves a column as it is.
    const values = {
      state: COLUMNS[current.state],
      lastSuccessAt: current.lastSuccessAt ?? undefined,
      lastFailureAt: current.lastFailureAt ?? undefined,
      unhealthySince:
        current.state === 'healthy'
          ? null
          : (current.unhealthySince ?? undefined),
    };
    const upsert = this.prisma.sourceStatus.upsert({
      where: { source },
      create: { source, ...values },
      update: values,
    });
    if (!transition) {
      await upsert;
      return;
    }
    const { unhealthySince: _, ...change } = transition;
    try {
      await this.prisma.$transaction(
        [
          upsert,
          this.prisma.sourceTransition.create({
            data: {
              ...change,
              source,
              from: COLUMNS[transition.from],
              to: COLUMNS[transition.to],
            },
          }),
          this.prisma.outboxEvent.create({
            data: { id: transition.id, ...transitionEvent(source, transition) },
          }),
        ],
        // 2 s by default, less than a sleeping database needs to wake up (D-19).
        { maxWait: QUERY_TIMEOUT_MS },
      );
    } catch (error) {
      // An answer to a commit can be lost: the next attempt then finds its row.
      const stored =
        (error as { code?: string }).code === 'P2002' &&
        (await this.prisma.sourceTransition.findUnique({
          where: { id: transition.id },
        }));
      if (!stored) throw error;
    }
    this.onEvent();
  }
}
