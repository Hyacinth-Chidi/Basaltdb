import type pg from 'pg';
import type { ProjectHealth, ProjectOverview, TableSize, VpsStats } from '@basalt/shared';
import type { AdminPools } from '../servers/admin-pools.js';
import type { ServerRegistry } from '../servers/registry.js';
import type { ProjectRow } from './repo.js';

export interface ProjectSummaryStats { sizeBytes: number | null; connections: number | null; health: ProjectHealth }

const CONNECTION_WARN = 0.8;
const DISK_WARN = 0.85;

/**
 * Unreachable if the server is offline, disabled or unknown, or no connection figure exists;
 * warning above 80 % of the connection limit or above 85 % disk; healthy otherwise.
 */
export function projectHealth(
  connections: number | null,
  limit: number,
  serverStatus: string | null,
  disk: Pick<VpsStats, 'diskTotalBytes' | 'diskUsedBytes'>,
): ProjectHealth {
  if (serverStatus === null || serverStatus === 'offline' || serverStatus === 'disabled' || connections === null) return 'unreachable';
  if (limit > 0 && connections > limit * CONNECTION_WARN) return 'warning';
  const { diskTotalBytes: total, diskUsedBytes: used } = disk;
  if (total !== null && used !== null && total > 0 && used / total > DISK_WARN) return 'warning';
  return 'healthy';
}

/** Runs `fn` in a transaction whose timeouts are local to it, so a pooled connection never carries them into DDL. */
async function timeboxed<T>(client: pg.ClientBase, fn: () => Promise<T>): Promise<T> {
  try {
    await client.query('begin');
    await client.query("set local statement_timeout = '5s'");
    await client.query("set local lock_timeout = '500ms'");
    const out = await fn();
    await client.query('commit');
    return out;
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  }
}

async function timeboxedOnPool<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    return await timeboxed(client, () => fn(client));
  } finally {
    client.release();
  }
}

const UNREACHABLE: ProjectSummaryStats = { sizeBytes: null, connections: null, health: 'unreachable' };

/** Size, connections, tables and slow-query figures for the Projects table and the Overview. Never throws for a server problem. */
export class ProjectStats {
  constructor(private readonly o: { pools: AdminPools; registry: ServerRegistry; vps: { latest(): VpsStats } }) {}

  /** One query per server. */
  async summaries(rows: ProjectRow[]): Promise<Map<number, ProjectSummaryStats>> {
    const byMajor = new Map<number, ProjectRow[]>();
    for (const r of rows) byMajor.set(r.majorVersion, [...(byMajor.get(r.majorVersion) ?? []), r]);
    const out = new Map<number, ProjectSummaryStats>();
    await Promise.all([...byMajor].map(async ([major, projects]) => {
      const figures = await this.serverFigures(major, projects.map((p) => p.dbName));
      for (const p of projects) {
        const f = figures.figures.get(p.dbName);
        out.set(p.id, f ? this.summary(f, p.connectionLimit, figures.status) : UNREACHABLE);
      }
    }));
    return out;
  }

  async overview(row: ProjectRow): Promise<ProjectOverview> {
    const { figures, status } = await this.serverFigures(row.majorVersion, [row.dbName]);
    const f = figures.get(row.dbName);
    const base = { connectionLimit: row.connectionLimit };
    if (!f) return { ...base, ...UNREACHABLE, tableCount: null, largestTables: [], slowestQuery: null };
    const summary = this.summary(f, row.connectionLimit, status);
    const tables = await this.tables(row);
    return { ...base, ...summary, ...tables, slowestQuery: await this.slowestQuery(row) };
  }

  private summary(f: { sizeBytes: number; connections: number }, limit: number, status: string | null): ProjectSummaryStats {
    return { ...f, health: projectHealth(f.connections, limit, status, this.o.vps.latest()) };
  }

  /** Empty `figures` means the server could not be asked (offline, disabled or the query failed). */
  private async serverFigures(major: number, dbNames: string[]): Promise<{
    figures: Map<string, { sizeBytes: number; connections: number }>; status: string | null;
  }> {
    const figures = new Map<string, { sizeBytes: number; connections: number }>();
    let status: string | null = null;
    try {
      status = (await this.o.registry.managedServer(major))?.status ?? null;
      if (status === null || status === 'offline' || status === 'disabled') return { figures, status };
      const { rows } = await timeboxedOnPool(this.o.pools.get(major), (c) => c.query<{ datname: string; size: string; connections: string }>(
        `select d.datname, pg_database_size(d.datname) as size, coalesce(a.n, 0) as connections
         from pg_database d
         left join (select datname, count(*) as n from pg_stat_activity where backend_type = 'client backend' group by datname) a
           on a.datname = d.datname
         where d.datname = any($1::text[])`,
        [dbNames],
      ));
      for (const r of rows) figures.set(r.datname, { sizeBytes: Number(r.size), connections: Number(r.connections) });
    } catch {
      figures.clear();
    }
    return { figures, status };
  }

  private async tables(row: ProjectRow): Promise<{ tableCount: number | null; largestTables: TableSize[] }> {
    try {
      return await this.o.pools.withDatabase(row.majorVersion, row.dbName, (c) => timeboxed(c, async () => {
        const { rows } = await c.query<{ schema: string; name: string; total: string; tuples: number; n: string }>(
          // Runs as superuser inside a database the project role controls: besides the pinned search_path (withDatabase),
          // every catalog function, relation and the one operator without an exact pg_catalog match is schema-qualified.
          `select n.nspname as schema, c.relname as name, pg_catalog.pg_total_relation_size(c.oid) as total, c.reltuples as tuples,
                  pg_catalog.count(*) over () as n
           from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
           where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema')
             and n.nspname operator(pg_catalog.!~~) 'pg_toast%'
           order by total desc, n.nspname, c.relname
           limit 5`,
        );
        const largestTables = rows.map((r) => ({
          schema: r.schema, name: r.name, totalBytes: Number(r.total),
          rowEstimate: Number(r.tuples) < 0 ? null : Math.round(Number(r.tuples)),
        }));
        return { tableCount: rows.length > 0 ? Number(rows[0]!.n) : 0, largestTables };
      }));
    } catch {
      return { tableCount: null, largestTables: [] };
    }
  }

  private async slowestQuery(row: ProjectRow): Promise<ProjectOverview['slowestQuery']> {
    try {
      await this.o.pools.prepare(row.majorVersion);
      const { rows } = await timeboxedOnPool(this.o.pools.get(row.majorVersion), (c) => c.query<{ max_ms: number | null; since: Date | null }>(
        `select max(s.max_exec_time) as max_ms, min(s.minmax_stats_since) as since
         from pg_stat_statements s
         join pg_database d on d.oid = s.dbid
         join pg_roles r on r.oid = s.userid
         where d.datname = $1 and r.rolname = $2`,
        [row.dbName, row.roleName],
      ));
      const r = rows[0];
      if (!r || r.max_ms === null) return null;
      return { maxMs: Number(r.max_ms), since: r.since ? r.since.toISOString() : null };
    } catch {
      return null;
    }
  }
}
