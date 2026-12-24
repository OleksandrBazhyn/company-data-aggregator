import {
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service.js';
import { serviceStartedEvent } from './alert-event.js';

/** Announces every start, so that an unexpected restart is noticed. */
export class ServiceStart
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(ServiceStart.name);
  private writing = Promise.resolve();

  constructor(
    private readonly prisma: PrismaService,
    private readonly now: () => Date = () => new Date(),
    /** Called once the event is in the outbox. */
    private readonly onEvent: () => void = () => {},
  ) {}

  // Not awaited: an alert is no reason to hold up the start.
  onApplicationBootstrap(): void {
    this.writing = this.record();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.writing;
  }

  private async record(): Promise<void> {
    try {
      await this.prisma.outboxEvent.create({
        data: serviceStartedEvent(this.now()),
      });
      this.onEvent();
    } catch (error) {
      // Without the message: a database error may quote the data it was given.
      const { name, code } = error as { name?: string; code?: string };
      this.logger.error(
        `Could not record the start of the service: ${code ?? name}`,
      );
    }
  }
}
