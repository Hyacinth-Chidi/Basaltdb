import type pg from 'pg';
import type { ServerStatus, ServerView } from '@basalt/shared';
import type { Config } from '../config.js';
import { probeServer, type ProbeResult } from './probe.js';

interface ServerRow {
  id: number; name: string; kind: 'managed' | 'connected'; major_version: number; host: string; port: number;
  is_primary: boolean; status: string; status_detail: string | null; last_checked_at: Date | null;
}

const managedName = (major: number): string => `basalt-pg${major}`;

export interface RegistryOptions {
  /** Called after a probe finds a managed server online; errors are logged, not thrown. */
  onOnline?: (major: number) => Promise<void>;
  logger?: { warn(msg: string): void };
}

export class ServerRegistry {
  constructor(
    private readonly meta: pg.Pool,
    private readonly config: Config,
    private readonly opts: RegistryOptions = {},
  ) {}

  async syncManaged(): Promise<void> {
    const { pgVersions, pgPrimaryVersion, pgEndpoints } = this.config;
    const client = await this.meta.connect();
    try {
      await client.query('begin');
      for (const major of pgVersions) {
        const ep = pgEndpoints[major]!;
        await client.query(
          `insert into server (name, kind, major_version, host, port, is_primary)
           values ($1, 'managed', $2, $3, $4, $5)
           on conflict (name) do update
             set kind = 'managed', major_version = excluded.major_version, host = excluded.host,
                 port = excluded.port, is_primary = excluded.is_primary,
                 status = case when server.status = 'disabled' then 'unknown' else server.status end`,
          [managedName(major), major, ep.host, ep.port, major === pgPrimaryVersion],
        );
      }
      await client.query(
        `update server set status = 'disabled', is_primary = false
         where kind = 'managed' and not (major_version = any($1::int[]))`,
        [pgVersions],
      );
      await client.query('commit');
    } catch (e) {
      await client.query('rollback').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  /** The enabled (not disabled) managed server for a major version, or null. */
  async managedServer(major: number): Promise<{ id: number; name: string; majorVersion: number; status: ServerStatus } | null> {
    const { rows } = await this.meta.query<{ id: number; name: string; major_version: number; status: ServerStatus }>(
      `select id, name, major_version, status from server
       where kind = 'managed' and major_version = $1 and status <> 'disabled'`,
      [major],
    );
    const r = rows[0];
    return r ? { id: r.id, name: r.name, majorVersion: r.major_version, status: r.status } : null;
  }

  /** Every managed server (disabled ones included), ascending by version. */
  async listManaged(): Promise<Array<{ id: number; name: string; majorVersion: number; status: ServerStatus }>> {
    const { rows } = await this.meta.query<{ id: number; name: string; major_version: number; status: ServerStatus }>(
      "select id, name, major_version, status from server where kind = 'managed' order by major_version, id",
    );
    return rows.map((r) => ({ id: r.id, name: r.name, majorVersion: r.major_version, status: r.status }));
  }

  async probeAll(): Promise<ServerView[]> {
    const { rows } = await this.meta.query<ServerRow>(
      `select id, name, kind, major_version, host, port, is_primary, status, status_detail, last_checked_at
       from server order by major_version, id`,
    );
    const counts = await this.projectCounts();
    return Promise.all(rows.map((row) => this.probeRow(row, counts.get(row.id) ?? 0)));
  }

  private async projectCounts(): Promise<Map<number, number>> {
    const { rows } = await this.meta.query<{ server_id: number; n: string }>(
      "select server_id, count(*) as n from project where status = 'ready' group by server_id",
    );
    return new Map(rows.map((r) => [r.server_id, Number(r.n)]));
  }

  private async probeRow(row: ServerRow, projectCount: number): Promise<ServerView> {
    const base = {
      projectCount, publishedPort: row.kind === 'managed' ? (this.config.pgPublishedPorts[row.major_version] ?? null) : null,
      id: row.id, name: row.name, kind: row.kind, majorVersion: row.major_version, isPrimary: row.is_primary,
      host: row.host, port: row.port,
    };
    const noStats = { versionString: null, uptimeSeconds: null, connections: null, maxConnections: null, sharedBuffers: null };
    if (row.status === 'disabled') {
      return {
        ...base, status: 'disabled', statusDetail: row.status_detail, ...noStats,
        lastCheckedAt: row.last_checked_at?.toISOString() ?? null,
      };
    }
    const { pgAdminUser, pgAdminPassword } = this.config;
    const result: ProbeResult = await probeServer({ host: row.host, port: row.port }, pgAdminUser, pgAdminPassword, row.major_version);
    const status: ServerStatus = result.status;
    const detail = result.status === 'online' ? null : result.detail;
    const checked = await this.meta.query<{ last_checked_at: Date }>(
      `update server set status = $2, status_detail = $3, last_checked_at = now() where id = $1 returning last_checked_at`,
      [row.id, status, detail],
    );
    const lastCheckedAt = checked.rows[0]!.last_checked_at.toISOString();
    if (result.status !== 'online') return { ...base, status, statusDetail: detail, ...noStats, lastCheckedAt };
    if (row.kind === 'managed' && this.opts.onOnline) {
      await this.opts.onOnline(row.major_version).catch((e: unknown) => {
        this.opts.logger?.warn(`onOnline for Postgres ${row.major_version} failed: ${e instanceof Error ? e.message : String(e)}`);
      });
    }
    return {
      ...base, status, statusDetail: null, versionString: result.versionString, uptimeSeconds: result.uptimeSeconds,
      connections: result.connections, maxConnections: result.maxConnections, sharedBuffers: result.sharedBuffers, lastCheckedAt,
    };
  }
}
