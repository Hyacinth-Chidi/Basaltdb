import pg from 'pg';
import type { Config, PgEndpoint } from '../config.js';
import type { ServerRef } from '../servers/ref.js';
import { limitMessages, queryRows, ResultTooLargeError, type RawRow } from './rows-query.js';

const CONNECT_TIMEOUT_MS = 5000;
/** Basalt's own reads (schema panel, guard estimates, Explain, export) wait at most this long for a lock. */
const READ_LOCK_TIMEOUT_MS = 1000;
/** All the rows one of those reads may bring back, in characters. */
const READ_CHARS = 64_000_000;

const openFailures = new WeakSet<object>();
/** True for the error of a session that never opened (a refused login, a server that is down), not of a query in one. */
export const isOpenFailure = (e: unknown): boolean => typeof e === 'object' && e !== null && openFailures.has(e);

/** How the editor logs in: as the project's own role, never as basalt_admin. */
export interface ProjectLogin {
  major: number; database: string; user: string; password: string;
  /** A project on a connected server: which one, and where it is. */
  connected?: { server: ServerRef; endpoint: PgEndpoint };
}
export interface SessionOptions { applicationName: string; statementTimeoutMs: number; lockTimeoutMs: number }

/**
 * A session as the project role. The settings go in the startup packet, which outranks the role's and database's own
 * `ALTER … SET`, so the project can't lift the time limits, nor turn standard_conforming_strings off: with that off,
 * Postgres reads a backslash in a string differently from the checker, and could find a DELETE it never saw. The password is never logged or put in an error by this code.
 */
export async function connectAsProject(config: Config, login: ProjectLogin, o: SessionOptions): Promise<pg.Client> {
  const ep = login.connected?.endpoint ?? config.pgEndpoints[login.major];
  if (!ep) throw new Error(`No Postgres endpoint configured for version ${login.major}`);
  const client = new pg.Client({
    host: ep.host, port: ep.port, user: login.user, password: login.password, database: login.database,
    application_name: o.applicationName, connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    options: `-c statement_timeout=${Math.round(o.statementTimeoutMs)} -c lock_timeout=${Math.round(o.lockTimeoutMs)} -c standard_conforming_strings=on`,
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
  limitMessages(client);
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

/** Up to `maxRows` rows of `text`, over the extended protocol (see queryRows). */
export async function extendedQuery(client: pg.Client, text: string, values: ReadonlyArray<string | null> = [], maxRows = 10_000): Promise<RawRow[]> {
  const rows: RawRow[] = [];
  let chars = 0;
  await queryRows(client, text, values, {
    onRow: (row) => {
      chars += rowChars(row);
      if (chars > READ_CHARS) rows.length = 0;
      else if (rows.length < maxRows) rows.push(row);
    },
    next: () => (chars > READ_CHARS ? 0 : maxRows - rows.length),
  });
  if (chars > READ_CHARS) throw new ResultTooLargeError();
  return rows;
}

export function rowChars(row: RawRow): number {
  let n = 0;
  for (const v of row) n += v?.length ?? 0;
  return n;
}
