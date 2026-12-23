import type { SourceState as Column } from '../generated/prisma/client.js';
import {
  type PrismaService,
  QUERY_TIMEOUT_MS,
} from '../prisma/prisma.service.js';
import type { SourceState, Transition } from './source-state.js';
import type { SourceStateStore, StoredSource } from './source-state-store.js';

const COLUMNS: Record<SourceState, Column> = {
  healthy: 'HEALTHY',
  degraded: 'DEGRADED',
  down: 'DOWN',
  auth_failed: 'AUTH_FAILED',
};

export class PrismaSourceStateStore implements SourceStateStore {
  constructor(private readonly prisma: PrismaService) {}

  async load(sources: string[]): Promise<StoredSource[]> {
    const rows = await this.prisma.sourceStatus.findMany({
      where: { source: { in: sources } },
    });
    return rows.map((row) => ({
      ...row,
      state: row.state.toLowerCase() as SourceState,
    }));
  }

  async save(current: StoredSource, transition?: Transition): Promise<void> {
    const { source } = current;
    // A time is only ever replaced by a later one. None means that the stored one
    // could not be read, and `undefined` leaves a column as it is.
    const values = {
      state: COLUMNS[current.state],
      lastSuccessAt: current.lastSuccessAt ?? undefined,
      lastFailureAt: current.lastFailureAt ?? undefined,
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
    await this.prisma.$transaction(
      [
        upsert,
        this.prisma.sourceTransition.create({
          data: {
            ...transition,
            source,
            from: COLUMNS[transition.from],
            to: COLUMNS[transition.to],
          },
        }),
      ],
      // 2 s by default, less than a sleeping database needs to wake up (D-19).
      { maxWait: QUERY_TIMEOUT_MS },
    );
  }
}
