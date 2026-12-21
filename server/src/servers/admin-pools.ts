import pg from 'pg';
import type { Config } from '../config.js';
import { createPool } from '../db/meta.js';

const CONNECT_TIMEOUT_MS = 5000;

/** Per-server connections for basalt_admin: a small pool on `postgres`, and short-lived clients for other databases. */
export class AdminPools {
  private readonly pools = new Map<number, pg.Pool>();
  private readonly prepared = new Map<number, Promise<void>>();

  constructor(private readonly config: Config) {}

  private endpoint(major: number) {
    const ep = this.config.pgEndpoints[major];
    if (!ep) throw new Error(`No Postgres endpoint configured for version ${major}`);
    return ep;
  }

  get(major: number): pg.Pool {
    let pool = this.pools.get(major);
    if (!pool) {
      pool = createPool(this.endpoint(major), this.config.pgAdminUser, this.config.pgAdminPassword, 'postgres', 3, 30_000, CONNECT_TIMEOUT_MS);
      this.pools.set(major, pool);
    }
    return pool;
  }

  async withDatabase<T>(major: number, db: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const ep = this.endpoint(major);
    const client = new pg.Client({
      host: ep.host, port: ep.port, user: this.config.pgAdminUser, password: this.config.pgAdminPassword, database: db,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    });
    // An idle-connection error would otherwise crash the process; the failure surfaces from the running query.
    client.on('error', () => {});
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end().catch(() => {});
    }
  }

  /** `create extension pg_stat_statements` in `postgres`, once per process per server (retried after a failure). */
  prepare(major: number): Promise<void> {
    let p = this.prepared.get(major);
    if (!p) {
      p = this.get(major)
        .query('create extension if not exists pg_stat_statements')
        .then(() => undefined);
      this.prepared.set(major, p);
      p.catch(() => this.prepared.delete(major));
    }
    return p;
  }

  async closeAll(): Promise<void> {
    const pools = [...this.pools.values()];
    this.pools.clear();
    this.prepared.clear();
    await Promise.all(pools.map((p) => p.end().catch(() => {})));
  }
}
