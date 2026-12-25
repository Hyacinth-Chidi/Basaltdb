import type pg from 'pg';
import type { BackupStatus, ProjectHealth, ProjectOverview, ProjectSummary, TableSize, VpsStats } from '@basalt/shared';
import type { BackupRepo } from '../backups/repo.js';
import { nextRun } from '../backups/schedule.js';
import type { BackupSettings } from '../backups/settings.js';
import { quoteIdent } from '../db/meta.js';
import type { AdminPools } from '../servers/admin-pools.js';
import { isManaged, refKey, type ServerRef } from '../servers/ref.js';
import type { ServerRegistry } from '../servers/registry.js';
import type { ProjectRow } from './repo.js';

export interface ProjectSummaryStats {
  sizeBytes: number | null; connections: number | null; health: ProjectHealth;
  lastBackup: ProjectSummary['lastBackup']; nextBackupAt: string | null;
}

/** What the backups add to a project's health. */
export interface BackupHealth { lastAttemptFailed: boolean; noGoodBackupFor48h: boolean }

const CONNECTION_WARN = 0.8;
const DISK_WARN = 0.85;
const GOOD_BACKUP_WINDOW_MS = 48 * 3_600_000;

/**
 * Unreachable if the server is offline, disabled or unknown, or no connection figure exists;
 * warning above 80 % of the connection limit, above 85 % disk, or for either backup problem; healthy otherwise.
 */
export function projectHealth(
  connections: number | null,
  limit: number,
  serverStatus: string | null,
  disk: Pick<VpsStats, 'diskTotalBytes' | 'diskUsedBytes'>,
  backup: BackupHealth,
): ProjectHealth {
  if (serverStatus === null || serverStatus === 'offline' || serverStatus === 'disabled' || connections === null) return 'unreachable';
  if (limit > 0 && connections > limit * CONNECTION_WARN) return 'warning';
  const { diskTotalBytes: total, diskUsedBytes: used } = disk;
  if (total !== null && used !== null && total > 0 && used / total > DISK_WARN) return 'warning';
  if (backup.lastAttemptFailed || backup.noGoodBackupFor48h) return 'warning';
  return 'healthy';
}

/**
 * The latest backup attempt failed (whatever its kind); or nightly backups are on (`nightlyOn`: the project's switch
 * and the server's), the project is at least 48 hours old, and no backup has succeeded in the last 48 hours.
 */
export function backupHealth(f: {
  now: Date; createdAt: Date; nightlyOn: boolean; lastAttempt: BackupStatus | null; lastGoodAt: Date | null;
}): BackupHealth {
  const since = f.now.getTime() - GOOD_BACKUP_WINDOW_MS;
  return {
    lastAttemptFailed: f.lastAttempt === 'failed',
    noGoodBackupFor48h: f.nightlyOn && f.createdAt.getTime() <= since && (f.lastGoodAt === null || f.lastGoodAt.getTime() < since),
  };
}

/** A project's backup fields for the Projects table, and its health input. */
interface BackupFacts { lastBackup: ProjectSummary['lastBackup']; nextBackupAt: string | null; health: BackupHealth }

const NO_BACKUP_FACTS: BackupFacts = {
  lastBackup: null, nextBackupAt: null, health: { lastAttemptFailed: false, noGoodBackupFor48h: false },
};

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

/** A server that stopped answering without closing the connection can't time anything out itself: given up on after this long. */
const NO_ANSWER_MS = 10_000;

export async function timeboxedOnPool<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>, noAnswerMs = NO_ANSWER_MS): Promise<T> {
  const client = await pool.connect();
  let timer: NodeJS.Timeout | undefined;
  let silent: Error | undefined;
  const work = timeboxed(client, () => fn(client));
  work.catch(() => {}); // once given up on, its error has nobody to go to
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        silent = new Error(`no answer within ${noAnswerMs / 1000} s`);
        reject(silent);
      }, noAnswerMs);
    })]);
  } finally {
    clearTimeout(timer);
    client.release(silent); // with an error, the pool closes the connection
  }
}

const UNREACHABLE = { sizeBytes: null, connections: null, health: 'unreachable' } as const;

export interface ProjectStatsOptions {
  pools: AdminPools; registry: ServerRegistry; vps: { latest(): VpsStats };
  /** Each project's latest backup and next nightly run, for the summaries and health. */
  backups: { repo: BackupRepo; settings: BackupSettings };
  clock?: () => Date;
}

/**
 * Size, connections, tables and slow-query figures for the Projects table and the Overview, with each project's latest
 * backup and next nightly run. Never throws for a server problem.
 */
export class ProjectStats {
  private readonly clock: () => Date;

  constructor(private readonly o: ProjectStatsOptions) {
    this.clock = o.clock ?? (() => new Date());
  }

  /** One query per server, and two on Basalt's database for the backups. */
  async summaries(rows: ProjectRow[]): Promise<Map<number, ProjectSummaryStats>> {
    const byServer = new Map<string, ProjectRow[]>();
    for (const r of rows) byServer.set(refKey(r.server), [...(byServer.get(refKey(r.server)) ?? []), r]);
    const backups = await this.backupFacts(rows);
    const out = new Map<number, ProjectSummaryStats>();
    await Promise.all([...byServer.values()].map(async (projects) => {
      const figures = await this.serverFigures(projects[0]!.server, projects.map((p) => p.dbName));
      for (const p of projects) {
        out.set(p.id, this.summary(figures.figures.get(p.dbName), p.connectionLimit, figures.status, backups.get(p.id) ?? NO_BACKUP_FACTS));
      }
    }));
    return out;
  }

  /** Each project's connections and size now. One whose server or database can't be asked is left out. */
  async figures(rows: ProjectRow[]): Promise<Map<number, { connections: number; sizeBytes: number }>> {
    const byServer = new Map<string, ProjectRow[]>();
    for (const r of rows) byServer.set(refKey(r.server), [...(byServer.get(refKey(r.server)) ?? []), r]);
    const out = new Map<number, { connections: number; sizeBytes: number }>();
    await Promise.all([...byServer.values()].map(async (projects) => {
      const { figures } = await this.serverFigures(projects[0]!.server, projects.map((p) => p.dbName));
      for (const p of projects) {
        const f = figures.get(p.dbName);
        if (f) out.set(p.id, f);
      }
    }));
    return out;
  }

  /** Everything but its backups (the route adds those). */
  async overview(row: ProjectRow): Promise<Omit<ProjectOverview, 'backups'>> {
    const backups = (await this.backupFacts([row])).get(row.id) ?? NO_BACKUP_FACTS;
    const { figures, status } = await this.serverFigures(row.server, [row.dbName]);
    const f = figures.get(row.dbName);
    const base = { connectionLimit: row.connectionLimit };
    if (!f) return { ...base, ...UNREACHABLE, tableCount: null, largestTables: [], slowestQuery: null };
    const { sizeBytes, connections, health } = this.summary(f, row.connectionLimit, status, backups);
    const tables = await this.tables(row);
    return { ...base, sizeBytes, connections, health, ...tables, slowestQuery: await this.slowestQuery(row) };
  }

  /** Unreachable (no figures) wins over everything else; the backup fields come from Basalt's database either way. */
  private summary(
    f: { sizeBytes: number; connections: number } | undefined, limit: number, status: string | null, b: BackupFacts,
  ): ProjectSummaryStats {
    const backup = { lastBackup: b.lastBackup, nextBackupAt: b.nextBackupAt };
    if (!f) return { ...UNREACHABLE, ...backup };
    return { ...f, health: projectHealth(f.connections, limit, status, this.o.vps.latest(), b.health), ...backup };
  }

  /** Each project's latest attempt (never meta), the next nightly run while its and the server's are on, and health input. */
  private async backupFacts(rows: ProjectRow[]): Promise<Map<number, BackupFacts>> {
    const out = new Map<number, BackupFacts>();
    if (rows.length === 0) return out;
    const [schedule, latest] = await Promise.all([
      this.o.backups.settings.getSchedule(), this.o.backups.repo.latestByProject(rows.map((r) => r.id)),
    ]);
    const now = this.clock();
    const next = schedule.enabled ? nextRun(now, schedule.time).toISOString() : null;
    for (const p of rows) {
      const l = latest.get(p.id);
      const nightlyOn = schedule.enabled && p.backupsEnabled;
      out.set(p.id, {
        lastBackup: l ? { at: l.attempt.startedAt.toISOString(), status: l.attempt.status } : null,
        nextBackupAt: nightlyOn ? next : null,
        health: backupHealth({ now, createdAt: p.createdAt, nightlyOn, lastAttempt: l?.attempt.status ?? null, lastGoodAt: l?.lastGoodAt ?? null }),
      });
    }
    return out;
  }

  /** Empty `figures` means the server could not be asked (offline, disabled or the query failed). */
  private async serverFigures(ref: ServerRef, dbNames: string[]): Promise<{
    figures: Map<string, { sizeBytes: number; connections: number }>; status: string | null;
  }> {
    const figures = new Map<string, { sizeBytes: number; connections: number }>();
    let status: string | null = null;
    try {
      // A connected server's stored status is only as fresh as the last look at Server health: asking it settles it.
      status = isManaged(ref) ? ((await this.o.registry.managedServer(ref))?.status ?? null) : 'online';
      if (status === null || status === 'offline' || status === 'disabled') return { figures, status };
      const { rows } = await timeboxedOnPool(this.o.pools.get(ref), (c) => c.query<{ datname: string; size: string; connections: string }>(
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
      return await this.o.pools.withDatabase(row.server, row.dbName, (c) => timeboxed(c, async () => {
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
      await this.o.pools.prepare(row.server);
      const { rows } = await timeboxedOnPool(this.o.pools.get(row.server), async (c) => {
        // On a connected server the extension is there only if the owner added it, and its version may not say since when.
        const ext = isManaged(row.server) ? null : (await c.query<{ schema: string; since: boolean }>(
          `select n.nspname::text as schema, exists (select 1 from pg_attribute a join pg_class v on v.oid = a.attrelid
             where v.relnamespace = n.oid and v.relname = 'pg_stat_statements' and a.attname = 'minmax_stats_since') as since
           from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname = 'pg_stat_statements'`,
        )).rows[0];
        if (ext === undefined) return { rows: [] };
        return c.query<{ max_ms: number | null; since: Date | null }>(
          `select max(s.max_exec_time) as max_ms, ${ext === null || ext.since ? 'min(s.minmax_stats_since)' : 'null::timestamptz'} as since
           from ${ext === null ? '' : `${quoteIdent(ext.schema)}.`}pg_stat_statements s
           join pg_database d on d.oid = s.dbid
           join pg_roles r on r.oid = s.userid
           where d.datname = $1 and r.rolname = $2`,
          [row.dbName, row.roleName],
        );
      });
      const r = rows[0];
      if (!r || r.max_ms === null) return null;
      return { maxMs: Number(r.max_ms), since: r.since ? r.since.toISOString() : null };
    } catch {
      return null;
    }
  }
}
