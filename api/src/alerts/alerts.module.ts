import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { Heartbeat } from './heartbeat.js';
import { OutboxSender } from './outbox-sender.js';
import { PrismaOutboxStore } from './prisma-outbox-store.js';
import { PrismaSourceStateStore } from './prisma-source-state-store.js';
import { ServiceStart } from './service-start.js';
import { SourceStateService } from './source-state.service.js';
import { postWebhook } from './webhook.js';

@Module({
  providers: [
    {
      provide: OutboxSender,
      inject: [ConfigService, PrismaService],
      useFactory: (config: ConfigService<Env, true>, prisma: PrismaService) => {
        const url = config.get('ALERT_WEBHOOK_URL', { infer: true });
        // The environment is refused if there is an address without a secret.
        const secret = config.get('ALERT_WEBHOOK_SECRET', { infer: true })!;
        return new OutboxSender(
          new PrismaOutboxStore(prisma),
          url
            ? (event, at) => postWebhook({ url, secret }, event, at)
            : undefined,
          {
            sources: config.get('PROVIDERS', { infer: true }),
            reminderMs:
              config.get('ALERT_REMINDER_MIN', { infer: true }) * 60_000,
          },
        );
      },
    },
    {
      provide: SourceStateService,
      inject: [ConfigService, PrismaService, OutboxSender],
      useFactory: (
        config: ConfigService<Env, true>,
        prisma: PrismaService,
        sender: OutboxSender,
      ) =>
        new SourceStateService(
          new PrismaSourceStateStore(prisma, () => sender.wake()),
          {
            recoverySuccesses: config.get('RECOVERY_SUCCESSES', {
              infer: true,
            }),
            recoveryQuietMs:
              config.get('RECOVERY_QUIET_SEC', { infer: true }) * 1000,
            degradedPartials: config.get('DEGRADED_PARTIALS', { infer: true }),
          },
        ),
    },
    {
      provide: ServiceStart,
      inject: [PrismaService, OutboxSender],
      useFactory: (prisma: PrismaService, sender: OutboxSender) =>
        new ServiceStart(prisma, undefined, () => sender.wake()),
    },
    {
      provide: Heartbeat,
      inject: [ConfigService, PrismaService, OutboxSender],
      useFactory: (
        config: ConfigService<Env, true>,
        prisma: PrismaService,
        sender: OutboxSender,
      ) =>
        new Heartbeat(
          config.get('HEARTBEAT_URL', { infer: true }),
          prisma,
          sender,
        ),
    },
  ],
  exports: [SourceStateService],
})
export class AlertsModule {}
