import pg from 'pg';
import type { PgEndpoint } from '../config.js';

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

/** One short-lived connection per probe. Error details never include the password. */
export async function probeServer(
  endpoint: PgEndpoint, user: string, password: string, expectedMajor: number,
): Promise<ProbeResult> {
  const client = new pg.Client({
    host: endpoint.host, port: endpoint.port, user, password, database: 'postgres',
    connectionTimeoutMillis: 3000, query_timeout: 3000,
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
    if (major !== expectedMajor) {
      return { status: 'version-mismatch', detail: `expected ${expectedMajor}, found ${major}` };
    }
    return {
      status: 'online', versionString: row.version_string, versionNum: row.version_num,
      uptimeSeconds: row.uptime_seconds, connections: row.connections,
      maxConnections: row.max_connections, sharedBuffers: row.shared_buffers,
    };
  } catch {
    return {
      status: 'offline',
      detail: `can't reach ${endpoint.host}:${endpoint.port} — is basalt-pg${expectedMajor} running? Check that pg${expectedMajor} is in COMPOSE_PROFILES.`,
    };
  } finally {
    await client.end().catch(() => {});
  }
}
