import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { parseEnv } from '../config/env.js';
import {
  COMPANY_PROVIDERS,
  type CompanyDataProvider,
} from './provider.interface.js';
import { ProvidersModule } from './providers.module.js';

// Goes through the real ConfigModule, so the parsed array is what gets injected.
async function load(providers: string): Promise<CompanyDataProvider[]> {
  process.env['PROVIDERS'] = providers;
  process.env['DATABASE_URL'] = 'postgresql://u:p@localhost:5432/db';

  const moduleRef = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({
        isGlobal: true,
        ignoreEnvFile: true,
        validate: (raw) => parseEnv(raw as Record<string, string | undefined>),
      }),
      ProvidersModule,
    ],
  }).compile();

  return moduleRef.get(COMPANY_PROVIDERS);
}

describe('ProvidersModule', () => {
  const original = {
    PROVIDERS: process.env['PROVIDERS'],
    DATABASE_URL: process.env['DATABASE_URL'],
  };
  // Assigning `undefined` to process.env stores the string "undefined".
  afterEach(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('builds the providers listed in PROVIDERS, each once', async () => {
    const providers = await load(' mock, mock ');

    expect(providers.map((p) => p.name)).toEqual(['mock']);
  });

  it('fails on startup for an unknown provider', async () => {
    await expect(load('mock,nope')).rejects.toThrow(/nope/);
  });
});
