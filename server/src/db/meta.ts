import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import type { PgEndpoint } from '../config.js';

export function createPool(endpoint: PgEndpoint, user: string, password: string, database: string, max = 5, idleTimeoutMillis?: number, connectionTimeoutMillis?: number, options?: string): pg.Pool {
  const pool = new pg.Pool({
    host: endpoint.host, port: endpoint.port, user, password, database, max,
    ...(idleTimeoutMillis === undefined ? {} : { idleTimeoutMillis }),
    ...(connectionTimeoutMillis === undefined ? {} : { connectionTimeoutMillis }),
    ...(options === undefined ? {} : { options }),
  });
  // pg-pool re-emits idle-client errors (server restart, terminated backend) on the pool; without a listener
  // Node would exit. The broken client is already discarded, so just log and carry on; the next query reconnects.
  pool.on('error', (err) => {
    process.stderr.write(`pool error (${endpoint.host}:${endpoint.port}/${database}): ${err.message}\n`);
  });
  return pool;
}

export function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitForPostgres(
  endpoint: PgEndpoint,
  user: string,
  password: string,
  timeoutMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const client = new pg.Client({
      host: endpoint.host,
      port: endpoint.port,
      user,
      password,
      database: 'postgres',
      connectionTimeoutMillis: 5_000,
    });
    // Without a listener, an idle-connection error would crash the process.
    client.on('error', () => {});
    try {
      await client.connect();
      await client.query('SELECT 1');
      return;
    } catch {
      if (Date.now() >= deadline) {
        throw new Error(`Postgres at ${endpoint.host}:${endpoint.port} not reachable after ${Math.round(timeoutMs / 1000)}s`);
      }
    } finally {
      await client.end().catch(() => {});
    }
    await sleep(1_000);
  }
}

export async function ensureMetaDatabase(
  endpoint: PgEndpoint,
  user: string,
  password: string,
  dbName: string,
): Promise<void> {
  const pool = createPool(endpoint, user, password, 'postgres', 1);
  try {
    const exists = await pool.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
    if (exists.rowCount === 0) {
      await pool.query(`CREATE DATABASE ${quoteIdent(dbName)}`);
    }
  } finally {
    await pool.end();
  }
}

export async function runMigrations(pool: pg.Pool, dir: string): Promise<string[]> {
  const files = fs
    .readdirSync(dir)
    .filter((f) => /^\d+_.+\.sql$/.test(f))
    .sort();
  const applied: string[] = [];
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('basalt_migrations'))");
    try {
      await client.query(
        'CREATE TABLE IF NOT EXISTS basalt_migration (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
      );
      const done = new Set(
        (await client.query<{ name: string }>('SELECT name FROM basalt_migration')).rows.map((r) => r.name),
      );
      for (const file of files) {
        if (done.has(file)) continue;
        const sql = fs.readFileSync(path.join(dir, file), 'utf8');
        await client.query('BEGIN');
        try {
          await client.query(sql);
          await client.query('INSERT INTO basalt_migration (name) VALUES ($1)', [file]);
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        }
        applied.push(file);
      }
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtext('basalt_migrations'))");
    }
  } finally {
    client.release();
  }
  return applied;
}
