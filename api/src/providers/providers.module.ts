import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AlertsModule } from '../alerts/alerts.module.js';
import { SourceStateService } from '../alerts/source-state.service.js';
import type { Env } from '../config/env.js';
import { MetricsModule } from '../metrics/metrics.module.js';
import { MetricsService } from '../metrics/metrics.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { BreakerProvider } from '../resilience/breaker-provider.js';
import {
  type CacheEntry,
  CachedProvider,
} from '../resilience/cached-provider.js';
import { DeadlineProvider } from '../resilience/deadline-provider.js';
import { LimitProvider } from '../resilience/limit-provider.js';
import { MemoryStore } from '../resilience/memory-store.js';
import { PrismaSnapshotStore } from '../resilience/prisma-snapshot-store.js';
import { RetryProvider } from '../resilience/retry-provider.js';
import { SingleFlightProvider } from '../resilience/single-flight-provider.js';
import { SnapshotProvider } from '../resilience/snapshot-provider.js';
import { MockProvider, MockRequestsProvider } from './mock.provider.js';
import { checkProvider, loadPlugins } from './plugins.js';
import {
  COMPANY_PROVIDERS,
  type CompanyDataProvider,
} from './provider.interface.js';
import { ContentCheck, Probes } from './probes.js';

type ProviderFactory = (
  config: ConfigService<Env, true>,
) => CompanyDataProvider;

const AVAILABLE = new Map<string, ProviderFactory>([
  [
    'mock',
    (config) =>
      new MockProvider({ fault: config.get('MOCK_FAULT', { infer: true }) }),
  ],
  [
    'mock-requests',
    (config) =>
      new MockRequestsProvider({
        fault: config.get('MOCK_REQUESTS_FAULT', { infer: true }),
      }),
  ],
]);

async function createProviders(
  config: ConfigService<Env, true>,
  prisma: PrismaService,
  metrics: MetricsService,
  states: SourceStateService,
  probes: Probes,
): Promise<CompanyDataProvider[]> {
  const plugins = await loadPlugins(
    config.get('PLUGINS', { infer: true }),
    AVAILABLE.keys(),
  );
  const available = new Map<string, ProviderFactory>([
    ...AVAILABLE,
    ...plugins,
  ]);
  const names = new Set(config.get('PROVIDERS', { infer: true }));
  const cache = new MemoryStore<CacheEntry>();
  const snapshots = new PrismaSnapshotStore(prisma);
  const breaker = {
    failures: config.get('BREAKER_FAILURES', { infer: true }),
    pauseMs: config.get('BREAKER_PAUSE_SEC', { infer: true }) * 1000,
  };
  const deadlineMs = config.get('REQUEST_DEADLINE_MS', { infer: true });
  const probeCode = config.get('PROBE_CODE', { infer: true });

  const providers = [...names].map((name) => {
    const create = available.get(name);
    if (!create) {
      const known = [...available.keys()].join(', ');
      throw new Error(
        `Unknown provider "${name}" in PROVIDERS, known: ${known}`,
      );
    }
    const provider = create(config);
    checkProvider(name, provider);
    states.register(name);
    const checked = new ContentCheck(provider, probeCode);
    const guarded = new BreakerProvider(checked, {
      ...breaker,
      onCall: (response, durationMs, current) => {
        metrics.sourceCall(name, response, durationMs);
        states.onCall(name, response, current);
      },
      onOpen: (failure) => states.onOpen(name, failure),
    });
    metrics.registerSource(
      name,
      () => guarded.state,
      () => states.state(name),
    );
    const limited = new LimitProvider(guarded);
    const retried = new RetryProvider(limited);
    const source = new SnapshotProvider(retried, snapshots);
    probes.add(source);
    return new DeadlineProvider(
      new SingleFlightProvider(new CachedProvider(source, cache)),
      source,
      deadlineMs,
    );
  });

  // Alone they would find no company at all.
  if (providers.every((provider) => provider.role === 'auxiliary')) {
    throw new Error('PROVIDERS must name a provider that is not auxiliary');
  }
  return providers;
}

@Module({
  imports: [MetricsModule, AlertsModule],
  providers: [
    {
      provide: Probes,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) =>
        new Probes(
          config.get('PROBE_CODE', { infer: true }),
          config.get('PROBE_INTERVAL_MIN', { infer: true }) * 60_000,
        ),
    },
    {
      provide: COMPANY_PROVIDERS,
      inject: [
        ConfigService,
        PrismaService,
        MetricsService,
        SourceStateService,
        Probes,
      ],
      useFactory: createProviders,
    },
  ],
  exports: [COMPANY_PROVIDERS],
})
export class ProvidersModule {}
