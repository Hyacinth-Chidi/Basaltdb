import type pg from 'pg';
import type { ProjectMonitoring, RunningQuery, SlowQuery } from '@basalt/shared';
import { audit } from '../audit/audit.js';
import { quoteIdent } from '../db/meta.js';
import { AppError } from '../errors.js';
import type { ProjectRow } from '../projects/repo.js';
import type { ProjectService } from '../projects/service.js';
import type { ProjectStats } from '../projects/stats.js';
import { timeboxedOnPool } from '../projects/stats.js';
import type { AdminPools } from '../servers/admin-pools.js';
import { serverLabel } from '../servers/ref.js';
import type { SampleRepo } from './repo.js';

const TOP_QUERIES = 10;
const RUNNING_LIMIT = 50;
/** How much of a query's text the page gets. */
const QUERY_CHARS = 2000;
const DAY_MS = 86_400_000;

export interface MonitoringOptions {
  meta: pg.Pool; projects: Pick<ProjectService, 'getReady'>; stats: Pick<ProjectStats, 'figures'>; pools: AdminPools; samples: SampleRepo;
  clock?: () => Date;
}

/** What the Monitoring page shows, read as the server's admin: it needs no project password. */
export class MonitoringService {
  private readonly clock: () => Date;

  constructor(private readonly o: MonitoringOptions) {
    this.clock = o.clock ?? (() => new Date());
  }

  /** Never fails for a server problem: what can't be asked is null, and the recorded samples still show. */
  async overview(name: string): Promise<ProjectMonitoring> {
    const p = await this.o.projects.getReady(name);
    const [figures, connections, sizes] = await Promise.all([
      this.o.stats.figures([p]), this.o.samples.connections(p.id, new Date(this.clock().getTime() - DAY_MS)), this.o.samples.sizes(p.id),
    ]);
    const now = figures.get(p.id);
    const [cacheHitRatio, slowQueries] = now ? await Promise.all([this.cacheHitRatio(p), this.slowQueries(p)]) : [null, null];
    return {
      reachable: now !== undefined, connections: now?.connections ?? null, connectionLimit: p.connectionLimit, sizeBytes: now?.sizeBytes ?? null,
      connectionPoints: connections, sizePoints: sizes, cacheHitRatio, slowQueries,
    };
  }

  /** The queries running in the project's database now, longest first; a transaction left open counts too. */
  async running(name: string): Promise<RunningQuery[]> {
    const p = await this.o.projects.getReady(name);
    const { rows } = await this.asAdmin(p, (c) => c.query<{
      pid: number; started: string; role: string; app: string; state: string; ms: number; query: string; waiting: boolean;
    }>(
      // Epoch text, as in signalSession: a Date would lose the microseconds that tell one query from the next.
      `select a.pid, extract(epoch from a.query_start)::text as started, a.usename::text as role, a.application_name as app, a.state,
              extract(epoch from clock_timestamp() - case when a.state = 'active' then a.query_start else a.xact_start end)::float8 * 1000 as ms,
              left(a.query, ${QUERY_CHARS}) as query, coalesce(a.wait_event_type = 'Lock', false) as waiting
       from pg_stat_activity a
       where a.datname = $1 and a.backend_type = 'client backend' and a.pid <> pg_backend_pid() and a.query_start is not null
         and a.state in ('active', 'fastpath function call', 'idle in transaction', 'idle in transaction (aborted)')
       order by ms desc nulls last limit ${RUNNING_LIMIT}`,
      [p.dbName],
    ));
    return rows.map((r) => ({
      pid: r.pid, startedAt: r.started, role: r.role, application: r.app, durationMs: Math.max(0, Math.round(r.ms)), query: r.query,
      state: r.state.startsWith('idle') ? 'open-transaction' : r.waiting ? 'waiting' : 'running',
    }));
  }

  /** Cancels that one query: the process must still be running the query the page showed, in this project's database. */
  async cancel(name: string, q: { pid: number; startedAt: string }, ctx: { ip: string }): Promise<void> {
    const p = await this.o.projects.getReady(name);
    const { rows } = await this.asAdmin(p, (c) => c.query<{ ok: boolean; query: string; role: string }>(
      `select pg_cancel_backend(a.pid) as ok, left(a.query, ${QUERY_CHARS}) as query, a.usename::text as role from pg_stat_activity a
       where a.pid = $1 and a.datname = $2 and a.state in ('active', 'fastpath function call') and extract(epoch from a.query_start) = $3::numeric`,
      [q.pid, p.dbName, q.startedAt],
    ));
    if (!rows[0]?.ok) throw new AppError(404, 'not_running', 'That query has already finished.');
    await audit(this.o.meta, { action: 'query.cancelled', target: p.name, ip: ctx.ip, detail: { user: rows[0].role, sql: rows[0].query } });
  }

  private async asAdmin<T>(p: ProjectRow, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    try {
      return await timeboxedOnPool(this.o.pools.get(p.server), fn);
    } catch {
      throw new AppError(503, 'unreachable', `${serverLabel(p)} isn't reachable right now.`);
    }
  }

  /** How many of the blocks this database read came from memory, since its statistics were last reset. Null before it read any. */
  private async cacheHitRatio(p: ProjectRow): Promise<number | null> {
    try {
      const { rows } = await timeboxedOnPool(this.o.pools.get(p.server), (c) => c.query<{ ratio: number | null }>(
        'select blks_hit::float8 / nullif(blks_hit + blks_read, 0) as ratio from pg_stat_database where datname = $1', [p.dbName],
      ));
      return rows[0]?.ratio ?? null;
    } catch {
      return null;
    }
  }

  /** The slowest by mean time. Null: the server doesn't keep them (pg_stat_statements isn't there) or couldn't be asked. */
  private async slowQueries(p: ProjectRow): Promise<SlowQuery[] | null> {
    try {
      await this.o.pools.prepare(p.server);
      return await timeboxedOnPool(this.o.pools.get(p.server), async (c) => {
        const { rows: [ext] } = await c.query<{ schema: string }>(
          "select n.nspname::text as schema from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname = 'pg_stat_statements'",
        );
        if (!ext) return null;
        const { rows } = await c.query<{ query: string; calls: string; mean: number; max: number; rows: string }>(
          `select left(s.query, ${QUERY_CHARS}) as query, s.calls, s.mean_exec_time as mean, s.max_exec_time as max, s.rows
           from ${quoteIdent(ext.schema)}.pg_stat_statements s join pg_database d on d.oid = s.dbid join pg_roles r on r.oid = s.userid
           where d.datname = $1 and s.calls > 0 and (r.rolname <> current_user or r.rolname = $2)
           order by s.mean_exec_time desc limit ${TOP_QUERIES}`,
          [p.dbName, p.roleName],
        );
        return rows.map((r) => ({ query: r.query, calls: Number(r.calls), meanMs: r.mean, maxMs: r.max, rows: Number(r.rows) }));
      });
    } catch {
      return null;
    }
  }
}

