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
import {
  DeadlineProvider,
  reserveOf,
} from '../resilience/deadline-provider.js';
import { LimitProvider } from '../resilience/limit-provider.js';
import { MemoryStore } from '../resilience/memory-store.js';
import { PrismaSnapshotStore } from '../resilience/prisma-snapshot-store.js';
import { RetryProvider } from '../resilience/retry-provider.js';
import { SingleFlightProvider } from '../resilience/single-flight-provider.js';
import { SnapshotProvider } from '../resilience/snapshot-provider.js';
import type { SnapshotStore } from '../resilience/snapshot-store.js';
import {
  MockFallbackProvider,
  MockPartnerProvider,
  MockProvider,
  MockRequestsProvider,
  MOCK_SOURCES,
} from './mock.provider.js';
import { FallbackContent } from './fallback-content.js';
import { checkProvider, loadPlugins } from './plugins.js';
import {
  COMPANY_PROVIDERS,
  type CompanyDataProvider,
  isSupportSource,
} from './provider.interface.js';
import { ContentCheck, Probes } from './probes.js';

type ProviderFactory = (
  config: ConfigService<Env, true>,
) => CompanyDataProvider;

const BUILT_IN: Record<(typeof MOCK_SOURCES)[number], ProviderFactory> = {
  mock: (config) =>
    new MockProvider({ fault: config.get('MOCK_FAULT', { infer: true }) }),
  'mock-requests': (config) =>
    new MockRequestsProvider({
      fault: config.get('MOCK_REQUESTS_FAULT', { infer: true }),
    }),
  'mock-partner': (config) =>
    new MockPartnerProvider({
      fault: config.get('MOCK_PARTNER_FAULT', { infer: true }),
    }),
  'mock-fallback': (config) =>
    new MockFallbackProvider({
      fault: config.get('MOCK_FALLBACK_FAULT', { infer: true }),
    }),
};

const AVAILABLE = new Map<string, ProviderFactory>(Object.entries(BUILT_IN));

/** A fallback source keeps no snapshots: only its source may be `stale`. */
const NO_SNAPSHOTS: SnapshotStore = {
  load: () => Promise.resolve(undefined),
  save: () => Promise.resolve(),
  delete: () => Promise.resolve(),
};

/** The fallbacks by the name of the source each one stands in for. */
function fallbacksOf(
  providers: readonly CompanyDataProvider[],
): Map<string, CompanyDataProvider> {
  const fallbacks = new Map<string, CompanyDataProvider>();
  for (const provider of providers) {
    const { name, standsInFor } = provider;
    if (standsInFor === undefined) continue;
    const target = providers.find((p) => p.name === standsInFor);
    if (target?.role !== 'primary') {
      throw new Error(
        `"${name}" stands in for "${standsInFor}", which is not a primary provider named in PROVIDERS`,
      );
    }
    if (fallbacks.has(standsInFor)) {
      throw new Error(`"${standsInFor}" has more than one fallback`);
    }
    fallbacks.set(standsInFor, provider);
  }
  return fallbacks;
}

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

  const created = [...names].map((name) => {
    const create = available.get(name);
    if (!create) {
      const known = [...available.keys()].join(', ');
      throw new Error(
        `Unknown provider "${name}" in PROVIDERS, known: ${known}`,
      );
    }
    const provider = create(config);
    checkProvider(name, provider);
    return provider;
  });
  const fallbacks = fallbacksOf(created);

  // A fallback is asked once its source has failed, and gets what is then left
  // of the deadline of the request: at least the reserve (D-12).
  const reserveMs = reserveOf(deadlineMs);
  const deadlineOf = ({ name }: CompanyDataProvider) =>
    fallbacks.has(name) ? deadlineMs - reserveMs : deadlineMs;

  const providers = created.map((provider) => {
    const { name } = provider;
    states.register(name);
    const probed = new ContentCheck(provider, probeCode);
    const checked =
      provider.role === 'fallback' || isSupportSource(provider)
        ? new FallbackContent(probed, probeCode)
        : probed;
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
    const source = new SnapshotProvider(
      retried,
      provider.role === 'fallback' ? NO_SNAPSHOTS : snapshots,
    );
    probes.add(source);
    return new DeadlineProvider(
      new SingleFlightProvider(new CachedProvider(source, cache)),
      source,
      deadlineOf(provider),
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
