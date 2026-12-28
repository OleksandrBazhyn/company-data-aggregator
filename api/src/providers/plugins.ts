import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as z from 'zod';
import {
  type CompanyDataProvider,
  type DataCategory,
  type ProviderRole,
  isSupportSource,
} from './provider.interface.js';

/** What the core gives to the factory of a plugin source. */
export interface PluginContext {
  /** A copy of the process environment, for the variables of the plugin. */
  readonly env: Readonly<Record<string, string | undefined>>;
}

/**
 * The default export of a module named in PLUGINS. A plugin is code which runs
 * with all the rights of the service.
 */
export interface ProviderPlugin {
  /**
   * The factory of each source, by the name PROVIDERS enables it with; the
   * provider must have the same `name`. Only factories of enabled sources are
   * called, once, at startup. The fields of the provider are read then. Of an
   * error thrown here or by `fetch` only the `code` is logged, never the
   * message.
   */
  readonly sources: Readonly<
    Record<string, (context: PluginContext) => CompanyDataProvider>
  >;
}

export type ModuleLoader = (specifier: string) => Promise<unknown>;

// A name goes into cache keys, metric labels, database rows and the API answer.
export const SOURCE_NAME = /^[a-z][a-z0-9-]{0,63}$/;
const MAX_TIMEOUT_MS = 600_000;

// Records, so that a new value cannot be left out.
const CATEGORIES: Record<DataCategory, true> = {
  name: true,
  licenses: true,
  certificates: true,
  certificateRequests: true,
  vat: true,
  supportPartner: true,
};
const ROLES: Record<ProviderRole, true> = {
  primary: true,
  auxiliary: true,
  fallback: true,
};

const seconds = z.number().min(0);

/** What the core reads of a provider, besides its name. */
const providerSchema = z.object({
  categories: z.array(z.enum(Object.keys(CATEGORIES))),
  ttl: z.object({ freshSec: seconds, staleSec: seconds }),
  role: z.enum(Object.keys(ROLES)),
  standsInFor: z.string().regex(SOURCE_NAME).optional(),
  timeoutMs: z.number().int().min(1).max(MAX_TIMEOUT_MS).optional(),
  concurrency: z.number().int().min(1).optional(),
  fetch: z.custom((value) => typeof value === 'function'),
});

/** Throws if the core cannot work with the provider of the source `name`. */
export function checkProvider(
  name: string,
  provider: CompanyDataProvider,
): void {
  const result = providerSchema.safeParse(provider);
  const fields = result.success
    ? []
    : result.error.issues.map((issue) => issue.path.join('.') || 'provider');
  if (result.success && provider.name !== name) fields.push('name');
  if (
    result.success &&
    (provider.role === 'fallback') !== (provider.standsInFor !== undefined)
  ) {
    fields.push('standsInFor');
  }
  // Its empty answer is dropped whole, with whatever else it holds.
  if (
    result.success &&
    isSupportSource(provider) &&
    provider.categories.length > 1
  ) {
    fields.push('categories');
  }
  if (fields.length > 0) {
    throw new Error(
      `The provider of source "${name}" has wrong fields: ${fields.join(', ')}`,
    );
  }
}

/**
 * Loads the modules named in PLUGINS and returns the factories of their sources.
 * The errors quote neither the plugin nor the environment: either may hold
 * secrets.
 */
export async function loadPlugins(
  specifiers: readonly string[],
  builtIn: Iterable<string>,
  load: ModuleLoader = (specifier) => import(specifier),
  env: PluginContext['env'] = process.env,
): Promise<Map<string, () => CompanyDataProvider>> {
  const taken = new Set(builtIn);
  const sources = new Map<string, () => CompanyDataProvider>();

  for (const specifier of new Set(specifiers)) {
    const plugin = `Plugin "${specifier}" from PLUGINS`;
    for (const [name, factory] of await readPlugin(specifier, plugin, load)) {
      if (!SOURCE_NAME.test(name)) {
        throw new Error(
          `${plugin} has a source name which does not match ${SOURCE_NAME.source}`,
        );
      }
      if (taken.has(name)) {
        throw new Error(`${plugin} gives the source "${name}", already taken`);
      }
      taken.add(name);
      const source = `The source "${name}" of plugin "${specifier}"`;
      sources.set(name, () => {
        try {
          const made = factory({ env: { ...env } });
          if (made instanceof Promise) {
            // Its rejection must not reach the log as it is.
            made.catch(() => undefined);
            throw Object.assign(new Error(), { code: 'ASYNC_FACTORY' });
          }
          return contain(made, source);
        } catch (error) {
          throw new Error(`${source} failed to start (${errorCode(error)})`);
        }
      });
    }
  }
  return sources;
}

/**
 * A copy of the fields of a provider of a plugin, so that no code of the plugin
 * runs when the core reads them, and a `fetch` which fails with nothing but the
 * code: the core logs a rejection as it is.
 */
function contain(
  made: CompanyDataProvider,
  source: string,
): CompanyDataProvider {
  const { name, categories, ttl, role, standsInFor, timeoutMs, concurrency } =
    made;
  // Read apart from its object, which it is called on below.
  const fetch = Reflect.get(made, 'fetch') as CompanyDataProvider['fetch'];
  return {
    name,
    categories: Array.isArray(categories) ? [...categories] : categories,
    ttl:
      typeof ttl === 'object' && ttl !== null
        ? { freshSec: ttl.freshSec, staleSec: ttl.staleSec }
        : ttl,
    role,
    standsInFor,
    timeoutMs,
    concurrency,
    fetch:
      typeof fetch === 'function'
        ? async (code, options) => {
            try {
              return await fetch.call(made, code, options);
            } catch (error) {
              throw new Error(
                `${source} rejected a call (${errorCode(error)})`,
              );
            }
          }
        : fetch,
  };
}

async function readPlugin(
  specifier: string,
  plugin: string,
  load: ModuleLoader,
): Promise<[string, ProviderPlugin['sources'][string]][]> {
  // `import` would resolve a path against this file, not the working directory.
  const target =
    specifier.startsWith('.') || isAbsolute(specifier)
      ? pathToFileURL(resolve(specifier)).href
      : specifier;
  let loaded: unknown;
  try {
    loaded = await load(target);
  } catch (error) {
    throw new Error(`${plugin} could not be loaded (${errorCode(error)})`);
  }

  let list: [string, ProviderPlugin['sources'][string]][];
  try {
    list = sourcesOf(loaded);
  } catch (error) {
    throw new Error(`${plugin} could not be read (${errorCode(error)})`);
  }
  if (list.length === 0) {
    throw new Error(
      `${plugin} must have a default export with sources: a factory function for each source name`,
    );
  }
  return list;
}

/** Empty if the module does not have the shape of a plugin. */
function sourcesOf(
  loaded: unknown,
): [string, ProviderPlugin['sources'][string]][] {
  const sources = (loaded as { default?: { sources?: unknown } }).default
    ?.sources;
  const factory = z.custom<ProviderPlugin['sources'][string]>(
    (value) => typeof value === 'function',
  );
  if (!z.record(z.string(), factory).safeParse(sources).success) return [];
  // Not the parsed copy: zod drops a `__proto__` key instead of rejecting it.
  return Object.entries(sources as ProviderPlugin['sources']);
}

/** Only what looks like a code or the kind of an error: a text may hold secrets. */
function errorCode(error: unknown): string {
  try {
    const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)) {
      return code;
    }
    if (typeof name === 'string' && /^[A-Za-z]{0,32}Error$/.test(name)) {
      return name;
    }
  } catch {
    // A getter of the plugin threw.
  }
  return 'unknown error';
}
