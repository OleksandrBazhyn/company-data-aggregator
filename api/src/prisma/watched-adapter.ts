import { PrismaPg } from '@prisma/adapter-pg';

/**
 * The `pg` adapter, remembering whether the last operation which reached for the
 * database failed. Every query of the client goes through it, also those of a
 * transaction.
 */
export class WatchedPrismaPg extends PrismaPg {
  lastOperationFailed = false;

  override async connect(): ReturnType<PrismaPg['connect']> {
    const adapter = await super.connect();
    adapter.queryRaw = this.watch(adapter.queryRaw.bind(adapter));
    adapter.executeRaw = this.watch(adapter.executeRaw.bind(adapter));

    const begin = this.watch(adapter.startTransaction.bind(adapter));
    adapter.startTransaction = async (isolationLevel) => {
      const transaction = await begin(isolationLevel);
      transaction.queryRaw = this.watch(transaction.queryRaw.bind(transaction));
      transaction.executeRaw = this.watch(
        transaction.executeRaw.bind(transaction),
      );
      return transaction;
    };
    return adapter;
  }

  private watch<A extends unknown[], R>(
    operation: (...args: A) => Promise<R>,
  ): (...args: A) => Promise<R> {
    return async (...args) => {
      try {
        const result = await operation(...args);
        // A rollback which works does not undo the failure behind it.
        if (!isRollback(args[0])) this.lastOperationFailed = false;
        return result;
      } catch (error) {
        this.lastOperationFailed = true;
        throw error;
      }
    };
  }
}

function isRollback(query: unknown): boolean {
  const { sql } = (query ?? {}) as { sql?: string };
  return !!sql?.startsWith('ROLLBACK');
}
