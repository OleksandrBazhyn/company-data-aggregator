import type { OutboxEvent } from '../generated/prisma/client.js';
import {
  type PrismaService,
  QUERY_TIMEOUT_MS,
} from '../prisma/prisma.service.js';
import type { AlertEvent } from './alert-event.js';
import type { OutboxRow, OutboxStore } from './outbox-store.js';

const unclaimed = (now: Date) => [
  { claimedUntil: null },
  { claimedUntil: { lte: now } },
];

export class PrismaOutboxStore implements OutboxStore {
  constructor(private readonly prisma: PrismaService) {}

  async pending(): Promise<OutboxRow[]> {
    const rows = await this.prisma.outboxEvent.findMany({
      where: { nextAttemptAt: { not: null } },
      orderBy: { occurredAt: 'asc' },
    });
    return rows.map(toRow);
  }

  // One conditional UPDATE: of two senders only one changes the row.
  async claim(id: string, now: Date, until: Date): Promise<boolean> {
    const { count } = await this.prisma.outboxEvent.updateMany({
      where: { id, nextAttemptAt: { lte: now }, OR: unclaimed(now) },
      data: { claimedUntil: until },
    });
    return count === 1;
  }

  async delivered(id: string, at: Date): Promise<void> {
    await this.prisma.outboxEvent.update({
      where: { id },
      data: {
        deliveredAt: at,
        nextAttemptAt: null,
        claimedUntil: null,
        attempts: { increment: 1 },
      },
    });
  }

  async failed(id: string, nextAttemptAt: Date): Promise<void> {
    // Not if another sender has finished it meanwhile.
    await this.prisma.outboxEvent.updateMany({
      where: { id, nextAttemptAt: { not: null } },
      data: { nextAttemptAt, claimedUntil: null, attempts: { increment: 1 } },
    });
  }

  async drop(ids: string[], at: Date): Promise<number> {
    const { count } = await this.prisma.outboxEvent.updateMany({
      where: {
        id: { in: ids },
        nextAttemptAt: { not: null },
        OR: unclaimed(at),
      },
      data: { droppedAt: at, nextAttemptAt: null, claimedUntil: null },
    });
    return count;
  }

  async whileDown(
    source: string,
    decide: (last: OutboxRow | undefined) => AlertEvent | undefined,
  ): Promise<void> {
    await this.prisma.$transaction(
      async (tx) => {
        // Changes nothing, but locks the row until the end of the transaction.
        const { count } = await tx.sourceStatus.updateMany({
          where: { source, state: 'DOWN' },
          data: { state: 'DOWN' },
        });
        if (!count) return;
        const last = await tx.outboxEvent.findFirst({
          where: { source, type: 'source.down' },
          orderBy: { occurredAt: 'desc' },
        });
        const event = decide(last ? toRow(last) : undefined);
        if (event) await tx.outboxEvent.create({ data: event });
      },
      { maxWait: QUERY_TIMEOUT_MS },
    );
  }
}

function toRow(row: OutboxEvent): OutboxRow {
  return row as OutboxEvent & Pick<OutboxRow, 'type' | 'severity' | 'details'>;
}
