import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { ProviderResult } from '../providers/provider.interface.js';
import type { Snapshot, SnapshotStore } from './snapshot-store.js';

export class PrismaSnapshotStore implements SnapshotStore {
  constructor(private readonly prisma: PrismaService) {}

  async load(provider: string, code: string): Promise<Snapshot | undefined> {
    const row = await this.prisma.providerSnapshot.findUnique({
      where: { provider_code: { provider, code } },
    });
    if (!row) return undefined;
    // Only `save` writes the column.
    return {
      data: row.data as ProviderResult,
      fetchedAt: row.fetchedAt.toISOString(),
    };
  }

  async save(
    provider: string,
    code: string,
    { data, fetchedAt }: Snapshot,
  ): Promise<void> {
    const values = { data: data as Prisma.InputJsonObject, fetchedAt };
    await this.prisma.providerSnapshot.upsert({
      where: { provider_code: { provider, code } },
      create: { provider, code, ...values },
      update: values,
    });
  }

  async delete(provider: string, code: string): Promise<void> {
    // `delete` would throw for a company that was never saved.
    await this.prisma.providerSnapshot.deleteMany({
      where: { provider, code },
    });
  }
}
