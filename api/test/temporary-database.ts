import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import 'dotenv/config';

/**
 * A database of its own, on the server of `DATABASE_URL`: a sender takes every
 * event it finds, also those of the developer.
 */
export async function createTemporaryDatabase() {
  const server = process.env['DATABASE_URL']!;
  const name = `e2e_outbox_${process.pid}`;
  const url = new URL(server);
  url.pathname = `/${name}`;

  const run = async (connectionString: string, sql: string) => {
    const client = new pg.Client({ connectionString });
    await client.connect();
    try {
      await client.query(sql);
    } finally {
      await client.end();
    }
  };

  await run(server, `CREATE DATABASE ${name}`);
  const migrations = resolve('prisma/migrations');
  const sql = readdirSync(migrations, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((dir) =>
      readFileSync(resolve(migrations, dir, 'migration.sql'), 'utf8'),
    )
    .join('\n');
  await run(url.href, sql);

  return {
    url: url.href,
    drop: () => run(server, `DROP DATABASE ${name} WITH (FORCE)`),
  };
}
