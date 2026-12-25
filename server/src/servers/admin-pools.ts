import pg from 'pg';
import type { ToolTarget } from '../backups/pg-tools.js';
import type { Config } from '../config.js';
import { createPool } from '../db/meta.js';
import { isManaged, refKey, type AdminLogin, type ServerRef } from './ref.js';

const CONNECT_TIMEOUT_MS = 5000;
/** Startup option for sessions inside a project database: only the system catalog, then (never for functions) temp. */
export const PINNED_SEARCH_PATH = '-c search_path=pg_catalog,pg_temp';

/** The connected servers' logins (ConnectedServers); throws for one that isn't known or can't be opened. */
export interface ConnectedLogins { login(id: number): AdminLogin; verify(id: number): Promise<void> }

/**
 * Per-server connections for the server's superuser (basalt_admin on Basalt's own, the owner's on a connected one): a
 * small pool on `postgres`, and short-lived clients for other databases.
 */
export class AdminPools {
  private readonly pools = new Map<string, pg.Pool>();
  private readonly prepared = new Map<string, Promise<void>>();

  constructor(private readonly config: Config, private readonly connected?: ConnectedLogins) {}

  login(ref: ServerRef): AdminLogin {
    if (!isManaged(ref)) {
      if (!this.connected) throw new Error('No connected servers are configured');
      return this.connected.login(ref.connectedId);
    }
    const endpoint = this.config.pgEndpoints[ref];
    if (!endpoint) throw new Error(`No Postgres endpoint configured for version ${ref}`);
    return { endpoint, user: this.config.pgAdminUser, password: this.config.pgAdminPassword };
  }

  /**
   * Before a backup of, or a restore on, a connected server: its address must still lead to the server that was
   * connected, and to no other (ConnectedServers.verify). Basalt's own are always themselves.
   */
  async verify(ref: ServerRef): Promise<void> {
    if (!isManaged(ref)) await this.connected?.verify(ref.connectedId);
  }

  /** pg_dump's and pg_restore's target when they log in as the server's superuser. */
  toolTarget(ref: ServerRef, major: number, database: string): ToolTarget {
    if (isManaged(ref)) return { major, database };
    const { endpoint, user, password } = this.login(ref);
    return { major, database, endpoint, login: { user, password } };
  }

  get(ref: ServerRef): pg.Pool {
    const key = refKey(ref);
    let pool = this.pools.get(key);
    if (!pool) {
      const { endpoint, user, password } = this.login(ref);
      // Others may create objects in a connected server's `postgres` database: its sessions look only in the catalog.
      pool = createPool(endpoint, user, password, 'postgres', 3, 30_000, CONNECT_TIMEOUT_MS, isManaged(ref) ? undefined : PINNED_SEARCH_PATH);
      this.pools.set(key, pool);
    }
    return pool;
  }

  /** Closes a server's pool: its login changed, or it is no longer connected. */
  async drop(ref: ServerRef): Promise<void> {
    const key = refKey(ref);
    const pool = this.pools.get(key);
    this.pools.delete(key);
    this.prepared.delete(key);
    await pool?.end().catch(() => {});
  }

  /**
   * A superuser session inside a project database, whose contents (and database-level settings) the project role
   * controls. The search_path is pinned in the startup packet, which outranks ALTER DATABASE/ROLE … SET, so look-alike
   * functions, operators and relations the role plants in `public` (or a `basalt_admin` schema) are never resolved.
   */
  async withDatabase<T>(ref: ServerRef, db: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const { endpoint, user, password } = this.login(ref);
    const client = new pg.Client({
      host: endpoint.host, port: endpoint.port, user, password, database: db,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS, options: PINNED_SEARCH_PATH,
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

  /**
   * `create extension pg_stat_statements` in `postgres`, once per process per server (retried after a failure). Only
   * on Basalt's own servers: a connected one is used as it is.
   */
  prepare(ref: ServerRef): Promise<void> {
    if (!isManaged(ref)) return Promise.resolve();
    const key = refKey(ref);
    let p = this.prepared.get(key);
    if (!p) {
      p = this.get(ref)
        .query('create extension if not exists pg_stat_statements')
        .then(() => undefined);
      this.prepared.set(key, p);
      p.catch(() => this.prepared.delete(key));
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
