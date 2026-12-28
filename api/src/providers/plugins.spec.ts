import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CompanyDataProvider } from './provider.interface.js';
import { checkProvider, loadPlugins } from './plugins.js';

const FIXTURE = './test/fixtures/plugin/index.mjs';
const SECRET = 'token-hunter2';

const provider = (changes: object = {}) =>
  ({
    name: 'registry',
    categories: ['licenses'],
    ttl: { freshSec: 0, staleSec: 60 },
    role: 'primary',
    fetch: () => Promise.resolve({ status: 'unknown' }),
    ...changes,
  }) as unknown as CompanyDataProvider;

const modules =
  (found: Record<string, unknown>) =>
  (specifier: string): Promise<unknown> =>
    Promise.resolve({ default: found[specifier] });

const failing = (error: unknown) => () => Promise.reject(error as Error);

/** The message of what `work` throws, which must be all that the error says. */
async function messageOf(work: () => unknown): Promise<string> {
  const error = await Promise.resolve()
    .then(work)
    .then(
      () => undefined,
      (thrown: unknown) => thrown as Error,
    );
  // A cause would be logged with whatever the plugin said.
  expect(error?.cause).toBeUndefined();
  return error!.message;
}

describe('loadPlugins', () => {
  it('loads the module at a path relative to the working directory', async () => {
    const sources = await loadPlugins([FIXTURE], []);

    expect([...sources.keys()]).toEqual(['fixture-registry']);
    expect(sources.get('fixture-registry')!().name).toBe('fixture-registry');
  });

  it('turns a path into a file URL and leaves a package name as it is', async () => {
    const asked: string[] = [];
    await loadPlugins(
      ['./a.mjs', '../b.mjs', '/c.mjs', '@example/adapters'],
      [],
      (specifier) => {
        const name = `source-${asked.push(specifier)}`;
        return Promise.resolve({
          default: { sources: { [name]: () => provider() } },
        });
      },
    );

    expect(asked).toEqual([
      pathToFileURL(resolve('a.mjs')).href,
      pathToFileURL(resolve('../b.mjs')).href,
      pathToFileURL('/c.mjs').href,
      '@example/adapters',
    ]);
  });

  it('gives every factory a copy of the environment', async () => {
    let given: Record<string, string | undefined> = {};
    const env = { REGISTRY_KEY: SECRET };
    const sources = await loadPlugins(
      ['p'],
      [],
      modules({
        p: {
          sources: {
            registry: (context: { env: typeof given }) => {
              given = context.env;
              return provider();
            },
          },
        },
      }),
      env,
    );

    sources.get('registry')!();

    expect(given).toEqual(env);
    expect(given).not.toBe(env);
  });

  it('builds nothing until a source is asked for', async () => {
    let built = 0;
    await loadPlugins(
      ['p'],
      [],
      modules({ p: { sources: { registry: () => (built += 1) } } }),
    );

    expect(built).toBe(0);
  });

  it('names a module which cannot be loaded and the code, not the text', async () => {
    const error = Object.assign(new Error(SECRET), {
      code: 'ERR_MODULE_NOT_FOUND',
    });

    const message = await messageOf(() =>
      loadPlugins(['missing'], [], failing(error)),
    );

    expect(message).toContain('"missing"');
    expect(message).toContain('ERR_MODULE_NOT_FOUND');
    expect(message).not.toContain(SECRET);
  });

  it('fails for a path without a file', async () => {
    await expect(loadPlugins(['./nowhere.mjs'], [])).rejects.toThrow(
      '"./nowhere.mjs"',
    );
  });

  it.each([
    ['a text', SECRET],
    ['nothing', null],
    ['an odd code', { code: SECRET, name: SECRET }],
  ])('repeats nothing of a module which throws %s', async (_, thrown) => {
    const message = await messageOf(() =>
      loadPlugins(['p'], [], failing(thrown)),
    );

    expect(message).toContain('"p"');
    expect(message).not.toContain(SECRET);
  });

  it.each([
    ['no default export', undefined],
    ['no sources', {}],
    ['an empty list of sources', { sources: {} }],
    ['a list of sources', { sources: [() => provider()] }],
    ['a source without a factory', { sources: { registry: provider() } }],
  ])('rejects a plugin with %s', async (_, plugin) => {
    await expect(
      loadPlugins(['p'], [], modules({ p: plugin })),
    ).rejects.toThrow(/"p".*sources/);
  });

  it.each(['Registry', 'a:b', 'a,b', '', '__proto__', 'x'.repeat(65)])(
    'rejects the source name %p',
    async (name) => {
      const sources = Object.fromEntries([[name, () => provider()]]);

      await expect(
        loadPlugins(['p'], [], modules({ p: { sources } })),
      ).rejects.toThrow(/"p".*name/);
    },
  );

  it('rejects a name which a built-in source has', async () => {
    await expect(
      loadPlugins(
        ['p'],
        ['mock'],
        modules({ p: { sources: { mock: () => provider() } } }),
      ),
    ).rejects.toThrow(/"p".*"mock"/);
  });

  it('rejects a name which two plugins give', async () => {
    const plugin = { sources: { registry: () => provider() } };

    await expect(
      loadPlugins(['a', 'b'], [], modules({ a: plugin, b: plugin })),
    ).rejects.toThrow(/"b".*"registry"/);
  });

  it('loads a module listed twice once', async () => {
    const plugin = { sources: { registry: () => provider() } };

    const sources = await loadPlugins(['a', 'a'], [], modules({ a: plugin }));

    expect(sources.size).toBe(1);
  });

  it.each([
    [
      'throws',
      () => {
        throw Object.assign(new Error(SECRET), { code: 'NO_REGISTRY_KEY' });
      },
      'NO_REGISTRY_KEY',
    ],
    ['rejects', () => Promise.reject(new Error(SECRET)), 'ASYNC_FACTORY'],
  ])('reports safely a factory which %s', async (_, factory, told) => {
    const sources = await loadPlugins(
      ['p'],
      [],
      modules({ p: { sources: { registry: factory } } }),
    );

    const message = await messageOf(() => sources.get('registry')!());

    expect(message).toContain('"registry"');
    expect(message).toContain('"p"');
    expect(message).toContain(told);
    expect(message).not.toContain(SECRET);
  });
});

describe('a source of a plugin', () => {
  const broken = () => {
    throw Object.assign(new Error(SECRET), { code: 'NO_SESSION' });
  };
  const load = async (made: unknown) => {
    const sources = await loadPlugins(
      ['p'],
      [],
      modules({ p: { sources: { registry: () => made } } }),
    );
    return sources.get('registry')!;
  };

  it('keeps the fields and calls fetch on the provider itself', async () => {
    class Source {
      readonly categories = ['licenses'];
      readonly ttl = { freshSec: 1, staleSec: 2 };
      readonly timeoutMs = 7;
      readonly concurrency = 3;
      readonly #answer = { status: 'unknown', fetchedAt: 'then' };
      get name() {
        return 'registry';
      }
      get role() {
        return 'auxiliary';
      }
      fetch() {
        return Promise.resolve(this.#answer);
      }
    }

    const made = (await load(new Source()))();

    expect(made).toMatchObject({
      name: 'registry',
      categories: ['licenses'],
      ttl: { freshSec: 1, staleSec: 2 },
      role: 'auxiliary',
      timeoutMs: 7,
      concurrency: 3,
    });
    await expect(made.fetch('12345678')).resolves.toEqual({
      status: 'unknown',
      fetchedAt: 'then',
    });
  });

  it.each([
    [
      'rejects',
      () =>
        Promise.reject(
          Object.assign(new Error(SECRET, { cause: SECRET }), {
            request: { key: SECRET },
          }),
        ),
      'Error',
    ],
    ['throws', broken, 'NO_SESSION'],
    ['rejects a text', () => Promise.reject(SECRET as never), 'unknown error'],
    [
      'rejects an error which cannot be read',
      () =>
        Promise.reject({
          get code(): string {
            throw new Error(SECRET);
          },
        } as never),
      'unknown error',
    ],
  ])(
    'passes on only the code when fetch %s',
    async (_, fetch: () => unknown, told) => {
      const made = (await load(provider({ fetch })))();

      const error = await made.fetch('12345678').then(
        () => undefined,
        (thrown: unknown) => thrown as Error,
      );

      expect(error!.message).toBe(
        `The source "registry" of plugin "p" rejected a call (${told})`,
      );
      expect(Object.keys(error!)).toEqual([]);
      expect(error!.cause).toBeUndefined();
      expect(error!.stack).not.toContain(SECRET);
    },
  );

  it.each(['name', 'role', 'ttl', 'categories', 'fetch', 'timeoutMs'])(
    'reports safely a getter of %s which throws',
    async (field) => {
      const made = provider();
      Object.defineProperty(made, field, { get: broken });
      const create = await load(made);

      const message = await messageOf(create);

      expect(message).toBe(
        'The source "registry" of plugin "p" failed to start (NO_SESSION)',
      );
    },
  );

  it('reports safely a getter inside ttl which throws', async () => {
    const ttl = Object.defineProperty({ staleSec: 1 }, 'freshSec', {
      get: broken,
    });
    const create = await load(provider({ ttl }));

    expect(await messageOf(create)).not.toContain(SECRET);
  });

  it.each([
    ['default', Object.defineProperty({}, 'default', { get: broken })],
    [
      'sources',
      { default: Object.defineProperty({}, 'sources', { get: broken }) },
    ],
    [
      'a factory',
      {
        default: {
          sources: Object.defineProperty({}, 'registry', {
            get: broken,
            enumerable: true,
          }),
        },
      },
    ],
  ])('reports safely a getter of %s which throws', async (_, module) => {
    const message = await messageOf(() =>
      loadPlugins(['p'], [], () => Promise.resolve(module)),
    );

    expect(message).toBe(
      'Plugin "p" from PLUGINS could not be read (NO_SESSION)',
    );
  });

  it('may be a fallback which says what it stands in for', async () => {
    const create = await load(
      provider({ role: 'fallback', standsInFor: 'mock' }),
    );

    expect(create()).toMatchObject({ role: 'fallback', standsInFor: 'mock' });
  });
});

describe('checkProvider', () => {
  it.each([
    ['a fallback without a target', { role: 'fallback' }],
    ['a target which is no name', { role: 'fallback', standsInFor: 'No name' }],
    ['a target without the role', { standsInFor: 'mock' }],
  ])('rejects %s', (_, changes) => {
    expect(() => checkProvider('registry', provider(changes))).toThrow(
      /standsInFor/,
    );
  });

  it('accepts a provider, also one of a class', () => {
    class Source {
      readonly categories = [];
      readonly ttl = { freshSec: 0, staleSec: 0 };
      readonly timeoutMs = 60_000;
      readonly concurrency = 1;
      get name() {
        return 'registry';
      }
      get role() {
        return 'fallback';
      }
      get standsInFor() {
        return 'mock';
      }
      fetch() {
        return Promise.resolve({ status: 'unknown' });
      }
    }

    expect(() =>
      checkProvider('registry', new Source() as unknown as CompanyDataProvider),
    ).not.toThrow();
  });

  it.each([
    ['name', { name: 'other' }],
    ['role', { role: 'main' }],
    ['ttl', { ttl: undefined }],
    ['ttl.freshSec', { ttl: { freshSec: -1, staleSec: 0 } }],
    ['ttl.staleSec', { ttl: { freshSec: 0, staleSec: Number.NaN } }],
    ['categories', { categories: 'licenses' }],
    ['categories.0', { categories: ['payments'] }],
    ['timeoutMs', { timeoutMs: 0 }],
    ['timeoutMs', { timeoutMs: 600_001 }],
    ['concurrency', { concurrency: 1.5 }],
    ['fetch', { fetch: undefined }],
  ])('rejects a wrong %s', async (field, changes) => {
    const message = await messageOf(() =>
      checkProvider('registry', provider(changes)),
    );

    expect(message).toContain('"registry"');
    expect(message).toContain(field);
  });

  it('rejects what is not a provider, without quoting it', async () => {
    const message = await messageOf(() =>
      checkProvider('registry', SECRET as unknown as CompanyDataProvider),
    );

    expect(message).not.toContain(SECRET);
  });
});
