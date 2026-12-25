import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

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
});
