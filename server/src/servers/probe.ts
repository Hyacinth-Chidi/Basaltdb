import pg from 'pg';
import type { PgEndpoint } from '../config.js';
import { PINNED_SEARCH_PATH } from './admin-pools.js';

export type ProbeResult =
  | { status: 'online'; versionString: string; versionNum: number; uptimeSeconds: number; connections: number; maxConnections: number; sharedBuffers: string }
  | { status: 'offline' | 'version-mismatch'; detail: string };

const STATS_SQL = `select
  current_setting('server_version') as version_string,
  current_setting('server_version_num')::int as version_num,
  extract(epoch from now() - pg_postmaster_start_time())::int as uptime_seconds,
  (select count(*) from pg_stat_activity)::int as connections,
  current_setting('max_connections')::int as max_connections,
  current_setting('shared_buffers') as shared_buffers`;

const NETWORK_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'EAI_AGAIN', 'ETIMEDOUT']);
const AUTH_SQLSTATES = new Set(['28P01', '28000']);

/**
 * Distinguishes "not running" from "wrong login" from anything else. Never includes the password. `expectedMajor` is
 * null for a connected server.
 */
export function describeFailure(e: unknown, endpoint: PgEndpoint, user: string, expectedMajor: number | null): string {
  const err = e as { code?: unknown; message?: unknown };
  const code = typeof err?.code === 'string' ? err.code : undefined;
  const message = typeof err?.message === 'string' ? err.message : String(e);
  const where = `${endpoint.host}:${endpoint.port}`;
  if ((code !== undefined && NETWORK_CODES.has(code)) || /timeout (exceeded when trying to connect|expired)/i.test(message)) {
    if (expectedMajor === null) return `can't reach ${where} — is the container running, and on Basaltdb's network?`;
    return `can't reach ${where} — is basalt-pg${expectedMajor} running? Check that pg${expectedMajor} is in COMPOSE_PROFILES.`;
  }
  if (code !== undefined && AUTH_SQLSTATES.has(code)) {
    if (expectedMajor === null) return `reachable at ${where} but the login failed — enter it again with Edit connection.`;
    return `reachable at ${where} but login as ${user} failed — check BASALT_PG_ADMIN_PASSWORD.`;
  }
  return `probe of ${where} failed: ${code ?? 'error'} ${message.slice(0, 200)}`;
}

/** One short-lived connection per probe. Error details never include the password. `expectedMajor` null: any will do. */
export async function probeServer(
  endpoint: PgEndpoint, user: string, password: string, expectedMajor: number | null,
): Promise<ProbeResult> {
  const client = new pg.Client({
    host: endpoint.host, port: endpoint.port, user, password, database: 'postgres',
    connectionTimeoutMillis: 3000, query_timeout: 3000, options: PINNED_SEARCH_PATH,
  });
  // A dropped connection emits 'error' on the client; without a listener that would crash the process.
  client.on('error', () => {});
  try {
    await client.connect();
    const row = (await client.query(STATS_SQL)).rows[0] as {
      version_string: string; version_num: number; uptime_seconds: number;
      connections: number; max_connections: number; shared_buffers: string;
    };
    const major = Math.floor(row.version_num / 10000);
    if (expectedMajor !== null && major !== expectedMajor) {
      return { status: 'version-mismatch', detail: `expected ${expectedMajor}, found ${major}` };
    }
    return {
      status: 'online', versionString: row.version_string, versionNum: row.version_num,
      uptimeSeconds: row.uptime_seconds, connections: row.connections,
      maxConnections: row.max_connections, sharedBuffers: row.shared_buffers,
    };
  } catch (e) {
    return { status: 'offline', detail: describeFailure(e, endpoint, user, expectedMajor) };
  } finally {
    await client.end().catch(() => {});
  }
}
