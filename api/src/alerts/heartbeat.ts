import {
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';

export const HEARTBEAT_INTERVAL_MS = 60_000;
export const HEARTBEAT_TIMEOUT_MS = 5000;

/**
 * Calls an external monitor once a minute while the service can do its work, so
 * that its silence raises an alarm (D-6). While the last operation with the
 * database has worked, that is taken for its state and nothing asks it (D-19).
 */
export class Heartbeat implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(Heartbeat.name);
  private timer: NodeJS.Timeout | undefined;
  /** Why the latest beat did not reach the monitor, logged when it changes. */
  private problem: string | null = null;

  constructor(
    private readonly url: string | undefined,
    private readonly database: {
      readonly lastOperationFailed: boolean;
      /** One cheap query. */
      ping(): Promise<void>;
    },
    private readonly sender: { alive(): boolean; wake(): void },
  ) {}

  onApplicationBootstrap(): void {
    const { url } = this;
    if (!url) return;
    this.timer = setInterval(() => void this.beat(url), HEARTBEAT_INTERVAL_MS);
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  private async beat(url: string): Promise<void> {
    const problem = await this.send(url);
    if (problem !== this.problem) {
      if (problem) this.logger.warn(`Heartbeat stopped: ${problem}`);
      else this.logger.log('Heartbeat resumed');
      this.problem = problem;
    }
  }

  /** `null` once the monitor has it, otherwise why not, without the address. */
  private async send(url: string): Promise<string | null> {
    if (this.database.lastOperationFailed) {
      // Or one failure of an idle service would silence it until the next
      // request, long after the database is back.
      try {
        await this.database.ping();
      } catch {
        return 'the last database operation failed';
      }
    }
    if (!this.sender.alive()) {
      // The database has just answered, while the sender may be in a pause of
      // hours after an outage.
      this.sender.wake();
      return 'the alert sender is not working';
    }
    try {
      const response = await fetch(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(HEARTBEAT_TIMEOUT_MS),
      });
      await response.body?.cancel();
      return response.ok ? null : `HTTP ${response.status}`;
    } catch (error) {
      const { name, cause } = error as Error & { cause?: { code?: string } };
      return cause?.code ?? name;
    }
  }
}
