import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import { MockProvider } from './mock.provider.js';
import {
  COMPANY_PROVIDERS,
  type CompanyDataProvider,
} from './provider.interface.js';

const AVAILABLE = new Map<string, () => CompanyDataProvider>([
  ['mock', () => new MockProvider()],
]);

function createProviders(
  config: ConfigService<Env, true>,
): CompanyDataProvider[] {
  const names = new Set(config.get('PROVIDERS', { infer: true }));

  return [...names].map((name) => {
    const create = AVAILABLE.get(name);
    if (!create) {
      const known = [...AVAILABLE.keys()].join(', ');
      throw new Error(
        `Unknown provider "${name}" in PROVIDERS, known: ${known}`,
      );
    }
    return create();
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
