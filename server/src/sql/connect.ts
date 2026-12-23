import pg from 'pg';
import Cursor from 'pg-cursor';
import type { Config } from '../config.js';

/** Every value as Postgres's own text: no number, date or JSON parsing, so nothing loses digits or shape. */
export const RAW_TEXT = { getTypeParser: () => (v: string) => v } as unknown as pg.CustomTypesConfig;

const CONNECT_TIMEOUT_MS = 5000;
/** Basalt's own reads (schema panel, guard estimates, Explain, export) wait at most this long for a lock. */
const READ_LOCK_TIMEOUT_MS = 1000;

const openFailures = new WeakSet<object>();
/** True for the error of a session that never opened (a refused login, a server that is down), not of a query in one. */
export const isOpenFailure = (e: unknown): boolean => typeof e === 'object' && e !== null && openFailures.has(e);

/** How the editor logs in: as the project's own role, never as basalt_admin. */
export interface ProjectLogin { major: number; database: string; user: string; password: string }
export interface SessionOptions { applicationName: string; statementTimeoutMs: number; lockTimeoutMs: number }

/**
 * A session as the project role. The timeouts go in the startup packet, which outranks the role's and database's own
 * `ALTER … SET`, so the project can't lift them. The password is never logged or put in an error by this code.
 */
export async function connectAsProject(config: Config, login: ProjectLogin, o: SessionOptions): Promise<pg.Client> {
  const ep = config.pgEndpoints[login.major];
  if (!ep) throw new Error(`No Postgres endpoint configured for version ${login.major}`);
  const client = new pg.Client({
    host: ep.host, port: ep.port, user: login.user, password: login.password, database: login.database,
    application_name: o.applicationName, connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    options: `-c statement_timeout=${Math.round(o.statementTimeoutMs)} -c lock_timeout=${Math.round(o.lockTimeoutMs)}`,
  });
  // An idle-connection error would otherwise crash the process; the failure surfaces from the running query.
  client.on('error', () => {});
  try {
    await client.connect();
  } catch (e) {
    await client.end().catch(() => {});
    if (typeof e === 'object' && e !== null) openFailures.add(e);
    throw e;
  }
  return client;
}

/**
 * `fn` inside START TRANSACTION READ ONLY plus a savepoint: in a subtransaction Postgres refuses
 * `SET transaction_read_only = off`, so nothing `fn` runs can write. Always rolled back, always closed.
 */
export async function withReadOnlySession<T>(
  config: Config, login: ProjectLogin, o: { applicationName: string; statementTimeoutMs: number },
  fn: (c: pg.Client) => Promise<T>,
): Promise<T> {
  const client = await connectAsProject(config, login, { ...o, lockTimeoutMs: READ_LOCK_TIMEOUT_MS });
  try {
    await client.query('start transaction read only');
    await client.query('savepoint basalt_read_only');
    return await fn(client);
  } finally {
    await client.query('rollback').catch(() => {});
    await client.end().catch(() => {});
  }
}

/**
 * Up to `maxRows` rows of `text`, always over the extended protocol (pg uses the simple one for a query without
 * parameters, which would run every command in text the server reads differently from the parser). Values are
 * Postgres's own text.
 */
export async function extendedQuery(client: pg.Client, text: string, values: unknown[] = [], maxRows = 10_000): Promise<Array<Array<string | null>>> {
  const cursor = client.query(new Cursor<Array<string | null>>(text, values, { rowMode: 'array', types: RAW_TEXT }));
  try {
    return await cursor.read(maxRows);
  } finally {
    await cursor.close().catch(() => {});
  }
}
