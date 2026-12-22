import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import {
  type CacheEntry,
  CachedProvider,
} from '../resilience/cached-provider.js';
import { MemoryStore } from '../resilience/memory-store.js';
import { SingleFlightProvider } from '../resilience/single-flight-provider.js';
import { MockProvider } from './mock.provider.js';
import {
  COMPANY_PROVIDERS,
  type CompanyDataProvider,
} from './provider.interface.js';

type ProviderFactory = (
  config: ConfigService<Env, true>,
) => CompanyDataProvider;

const AVAILABLE = new Map<string, ProviderFactory>([
  [
    'mock',
    (config) =>
      new MockProvider({ fault: config.get('MOCK_FAULT', { infer: true }) }),
  ],
]);

function createProviders(
  config: ConfigService<Env, true>,
): CompanyDataProvider[] {
  const names = new Set(config.get('PROVIDERS', { infer: true }));
  const cache = new MemoryStore<CacheEntry>();

  return [...names].map((name) => {
    const create = AVAILABLE.get(name);
    if (!create) {
      const known = [...AVAILABLE.keys()].join(', ');
      throw new Error(
        `Unknown provider "${name}" in PROVIDERS, known: ${known}`,
      );
    }
    return new SingleFlightProvider(new CachedProvider(create(config), cache));
  });
}

@Module({
  providers: [
    {
      provide: COMPANY_PROVIDERS,
      inject: [ConfigService],
      useFactory: createProviders,
    },
  ],
  exports: [COMPANY_PROVIDERS],
})
export class ProvidersModule {}
