import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { createTemporaryDatabase } from './temporary-database.js';

// Runs the real `main.ts`: what it does when the start fails is invisible to a
// test that builds the application itself.
describe('main (e2e)', () => {
  // Inside node_modules, so that the compiled files find the dependencies.
  const cache = resolve('node_modules/.cache');
  let dir: string;

  beforeAll(() => {
    mkdirSync(cache, { recursive: true });
    dir = mkdtempSync(join(cache, 'main-e2e-'));
    execFileSync(process.execPath, [
      resolve('node_modules/typescript/bin/tsc'),
      '-p',
      'tsconfig.build.json',
      '--outDir',
      dir,
      '--incremental',
      'false',
    ]);
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  }, 60_000);

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reports an invalid environment as JSON records only', () => {
    const run = spawnSync(process.execPath, [join(dir, 'main.js')], {
      // No `.env` here: the child sees only what is passed below.
      cwd: dir,
      env: {
        DATABASE_URL: 'mysql://user:hunter2@localhost/db',
        LOG_LEVEL: 'loud',
      },
      encoding: 'utf8',
      timeout: 30_000,
    });

    expect(run.status).toBe(1);
    expect(run.stderr).toBe('');
    const records = run.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { level: number; msg: string });
    expect(records).toContainEqual(
      expect.objectContaining({
        level: 60,
        msg: expect.stringContaining('LOG_LEVEL') as string,
      }),
    );
    expect(run.stdout).not.toContain('hunter2');
  }, 60_000);

  // Only the built files show how Node resolves what PLUGINS names.
  it('loads plugins by a path and by a package name', () => {
    const plugin = (name: string) =>
      `export default { sources: { '${name}': () => ({}) } };`;
    mkdirSync(join(dir, 'plugins'));
    writeFileSync(join(dir, 'plugins/local.mjs'), plugin('by-path'));
    const installed = join(dir, 'node_modules/fixture-adapters');
    mkdirSync(installed, { recursive: true });
    writeFileSync(
      join(installed, 'package.json'),
      '{"type":"module","exports":"./index.js"}',
    );
    writeFileSync(join(installed, 'index.js'), plugin('by-package'));

    const run = spawnSync(process.execPath, [join(dir, 'main.js')], {
      // The path is relative to this directory, not to the built loader.
      cwd: dir,
      env: {
        DATABASE_URL: 'postgresql://u:p@localhost:1/db',
        PLUGINS: './plugins/local.mjs,fixture-adapters',
        PROVIDERS: 'nope',
      },
      encoding: 'utf8',
      timeout: 30_000,
    });

    expect(run.status).toBe(1);
    expect(run.stdout).toContain('by-path, by-package');
  }, 60_000);

  async function freePort(): Promise<number> {
    const server = createServer().listen(0);
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    server.close();
    return port;
  }

  /** Runs the built service until `use` is done. */
  async function serve(
    env: Record<string, string>,
    use: (url: string) => Promise<void>,
    pickPort = freePort,
  ): Promise<string> {
    const database = await createTemporaryDatabase();
    try {
      for (let start = 1; ; start += 1) {
        const port = await pickPort();
        const child = spawn(process.execPath, [join(dir, 'main.js')], {
          cwd: dir,
          env: { DATABASE_URL: database.url, PORT: String(port), ...env },
        });
        // Now: a process which is already gone emits nothing more.
        const closed = once(child, 'close');
        let output = '';
        child.stdout.on('data', (chunk) => (output += chunk));
        child.stderr.on('data', (chunk) => (output += chunk));
        try {
          // Not the health check: whoever holds the port would answer it.
          for (let attempt = 0; ; attempt += 1) {
            if (output.includes(`Listening on port ${port}`)) break;
            if (attempt === 500 || child.exitCode !== null) break;
            await pause(20);
          }
          if (output.includes(`Listening on port ${port}`)) {
            await use(`http://127.0.0.1:${port}`);
          } else {
            // All of its output is there only once it has closed.
            child.kill();
            await closed;
            if (start < 3 && output.includes('EADDRINUSE')) continue;
            throw new Error(`Did not start:\n${output}`);
          }
        } finally {
          child.kill();
          await closed;
        }
        return output;
      }
    } finally {
      await database.drop();
    }
  }

  const status = async (url: string, token?: string) => {
    const headers: Record<string, string> = token
      ? { authorization: `Bearer ${token}` }
      : {};
    return (await fetch(url, { headers })).status;
  };

  it('does not take another server on the port for the service', async () => {
    const other = createHttpServer((_, response) => response.end()).listen(0);
    await once(other, 'listening');
    const taken = (other.address() as AddressInfo).port;
    let picks = 0;

    try {
      await serve(
        {},
        async (url) => {
          expect(await status(`${url}/companies/12345678`)).toBe(401);
        },
        async () => (picks++ === 0 ? taken : freePort()),
      );
    } finally {
      other.close();
    }
  }, 60_000);

  it('takes the token of the dev script and shows the docs in development', async () => {
    const secrets = {
      JWT_SECRET: 'invented-jwt-secret-of-the-main-test',
      METRICS_TOKEN: 'invented-metrics-token',
    };
    const token = execFileSync(
      process.execPath,
      [join(dir, 'auth/dev-token.js')],
      { cwd: dir, env: secrets, encoding: 'utf8' },
    ).trim();

    const output = await serve(
      { ...secrets, NODE_ENV: 'development' },
      async (url) => {
        const company = `${url}/companies/12345678`;
        expect(await status(company)).toBe(401);
        expect(await status(company, token)).toBe(200);
        expect(await status(`${url}/metrics`)).toBe(401);
        expect(await status(`${url}/metrics`, secrets.METRICS_TOKEN)).toBe(200);
        expect(await status(`${url}/docs`)).toBe(200);
        const docs = await fetch(`${url}/docs-json`);
        expect(await docs.json()).toMatchObject({
          components: { securitySchemes: { bearer: { scheme: 'bearer' } } },
          paths: {
            '/companies/{edrpou}': { get: { security: [{ bearer: [] }] } },
          },
        });
      },
    );

    for (const secret of [...Object.values(secrets), token.split('.')[1]]) {
      expect(output).not.toContain(secret);
    }
  }, 60_000);

  it('serves no docs in production and starts closed without a secret', async () => {
    const output = await serve({}, async (url) => {
      for (const path of ['/docs', '/docs-json', '/docs-yaml']) {
        expect(await status(`${url}${path}`)).toBe(404);
      }
      expect(await status(`${url}/companies/12345678`)).toBe(401);
    });

    expect(output).toContain('JWT_SECRET is not set');
  }, 60_000);

  it('serves the docs and the demo sign-in of a production demo', async () => {
    await serve(
      {
        JWT_SECRET: 'invented-jwt-secret-of-the-main-test',
        AUTH_DEMO_LOGIN: 'true',
      },
      async (url) => {
        expect(await status(`${url}/docs`)).toBe(200);
        const response = await fetch(`${url}/auth/demo`, {
          method: 'POST',
          headers: { 'x-requested-with': 'e2e' },
        });
        expect(response.status).toBe(200);
        const token = execFileSync(
          process.execPath,
          [join(dir, 'auth/dev-token.js')],
          {
            cwd: dir,
            env: {
              JWT_SECRET: 'invented-jwt-secret-of-the-main-test',
              AUTH_DEMO_LOGIN: 'true',
            },
            encoding: 'utf8',
          },
        ).trim();
        expect(await status(`${url}/companies/12345678`, token)).toBe(200);
      },
    );
  }, 60_000);

  it('does not start a demo with a plugin', () => {
    const run = spawnSync(process.execPath, [join(dir, 'main.js')], {
      cwd: dir,
      env: {
        DATABASE_URL: 'postgresql://u:p@localhost:1/db',
        AUTH_DEMO_LOGIN: 'true',
        PLUGINS: './plugins/real.mjs',
      },
      encoding: 'utf8',
      timeout: 30_000,
    });

    expect(run.status).toBe(1);
    expect(run.stdout).toContain('AUTH_DEMO_LOGIN');
  }, 60_000);

  it('limits, protects and opens to the listed origin what it serves', async () => {
    const origin = 'https://web.example.test';
    const output = await serve(
      { CORS_ORIGINS: origin, RATE_LIMIT: '2', TRUST_PROXY: 'loopback' },
      async (url) => {
        const company = `${url}/companies/12345678`;
        const from = (client: string) =>
          fetch(company, { headers: { 'x-forwarded-for': client, origin } });

        const preflight = await fetch(company, {
          method: 'OPTIONS',
          headers: { origin, 'access-control-request-method': 'GET' },
        });
        expect(preflight.status).toBe(204);
        expect(preflight.headers.get('access-control-allow-origin')).toBe(
          origin,
        );

        const first = await from('203.0.113.1');
        expect(first.status).toBe(401);
        expect(first.headers.get('x-content-type-options')).toBe('nosniff');
        expect((await from('203.0.113.1')).status).toBe(401);
        const refused = await from('203.0.113.1');
        expect(refused.status).toBe(429);
        expect(refused.headers.get('retry-after')).toBe('60');
        expect((await from('203.0.113.2')).status).toBe(401);
      },
    );

    expect(output).not.toContain('"level":50');
  }, 60_000);

  it('does not start with a wildcard in the origins', () => {
    const run = spawnSync(process.execPath, [join(dir, 'main.js')], {
      cwd: dir,
      env: {
        DATABASE_URL: 'postgresql://u:p@localhost:1/db',
        CORS_ORIGINS: '*',
      },
      encoding: 'utf8',
      timeout: 30_000,
    });

    expect(run.status).toBe(1);
    expect(run.stdout).toContain('CORS_ORIGINS');
  }, 60_000);

  it('issues no token without a secret', () => {
    const run = spawnSync(process.execPath, [join(dir, 'auth/dev-token.js')], {
      cwd: dir,
      env: {},
      encoding: 'utf8',
    });

    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('JWT_SECRET');
  });
});
