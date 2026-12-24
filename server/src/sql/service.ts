import type { Readable } from 'node:stream';
import type pg from 'pg';
import type { GuardReport, SavedQuery, SqlExplainResult, SqlHistoryPage, SqlRunRequest, SqlRunResult, SqlSchema, TableRowsRequest, TableRowsResult } from '@basalt/shared';
import { audit } from '../audit/audit.js';
import type { BackupRepo, RestoreJobRepo } from '../backups/repo.js';
import type { Config } from '../config.js';
import { AppError } from '../errors.js';
import { projectLoginMessage } from '../projects/login-errors.js';
import type { HbaLogger } from '../hba/manager.js';
import type { ProjectRepo, ProjectRow } from '../projects/repo.js';
import type { ProjectService } from '../projects/service.js';
import type { AdminPools } from '../servers/admin-pools.js';
import { isManaged, serverLabel } from '../servers/ref.js';
import { analyzeSql, type Analysis } from './analyze.js';
import { browseTable } from './browse.js';
import { isOpenFailure, type ProjectLogin } from './connect.js';
import { explain } from './explain.js';
import { exportQuery } from './export.js';
import { estimateHits, guardHits } from './guard.js';
import type { QueryHistoryRepo, SavedQueryRepo } from './repo.js';
import { refusal, toSqlError, type SqlRunner } from './runner.js';
import { ResultTooLargeError } from './rows-query.js';
import { readSchema } from './schema.js';
import { cutUtf8 } from './types.js';

/** How much of a run's text the audit log keeps. */
export const AUDIT_SQL_BYTES = 2048;

export interface SqlServiceDeps {
  config: Config; meta: pg.Pool;
  projects: Pick<ProjectService, 'getReady'>; projectRepo: Pick<ProjectRepo, 'getPassword'>;
  runner: SqlRunner; backups: Pick<BackupRepo, 'latestSucceeded'>; restores: Pick<RestoreJobRepo, 'listRunning'>;
  saved: SavedQueryRepo; history: QueryHistoryRepo; logger: HbaLogger;
  /** Where the connected servers are (AdminPools.login). */
  servers?: Pick<AdminPools, 'login'>;
}

/** Postgres refused the query, or its result was too large: something to tell the owner, not a fault in Basalt. */
const isQueryFailure = (e: unknown): boolean => e instanceof ResultTooLargeError || typeof (e as { code?: unknown }).code === 'string';

const pad = (n: number) => String(n).padStart(2, '0');
/** `<project>-<local yyyymmdd-hhmm>`, the server's time zone. */
function stamp(d: Date): string {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

export class SqlService {
  constructor(private readonly o: SqlServiceDeps) {}

  private async login(p: ProjectRow): Promise<ProjectLogin> {
    const password = await this.o.projectRepo.getPassword(p.id);
    if (password === null) {
      throw new AppError(409, 'no_password', p.source === 'adopted'
        ? `Basaltdb doesn't know ${p.roleName}'s password yet. Enter it to see its tables and use the SQL editor.` : `${p.name} has no stored password.`);
    }
    const login = { major: p.majorVersion, database: p.dbName, user: p.roleName, password };
    if (isManaged(p.server)) return login;
    if (!this.o.servers) throw new Error('No connected servers are configured');
    return { ...login, connected: { server: p.server, endpoint: this.o.servers.login(p.server).endpoint } };
  }

  private timeoutMs(p: ProjectRow): number {
    return p.editorTimeoutSeconds * 1000;
  }

  /** Runs one of Basalt's reads; a session that couldn't open is said in the same words as a run's. */
  private async reading<T>(p: ProjectRow, fn: (login: ProjectLogin) => Promise<T>): Promise<T> {
    const login = await this.login(p);
    try {
      return await fn(login);
    } catch (e) {
      if (!isOpenFailure(e)) throw e;
      const refused = projectLoginMessage(e, p);
      if (refused !== null) throw new AppError(409, 'login_refused', refused);
      throw new AppError(503, 'unreachable', `${serverLabel(p)} isn't reachable right now.`);
    }
  }

  /**
   * Checks, asks (409 needs_confirmation, with the facts the dialog shows) or runs, in that order: nothing reaches
   * Postgres before the guard has had its say. Read & write runs are audited before they start. `gone` says the
   * request was closed meanwhile: nobody would see the answer, and its cancel found no run to stop.
   */
  async run(name: string, req: SqlRunRequest, ctx: { ip: string; gone?: () => boolean }): Promise<SqlRunResult> {
    const project = await this.o.projects.getReady(name);
    const analysis = await analyzeSql(req.sql);
    if (analysis.ok && analysis.statements.length === 0) throw new AppError(400, 'empty', "There's nothing to run.");
    const refused = refusal(analysis, req.readOnly);
    if (refused) throw refused;
    if (!req.readOnly) {
      const restoring = (await this.o.restores.listRunning()).some((j) => j.mode === 'replace' && j.targetProjectId === project.id);
      if (restoring) {
        throw new AppError(409, 'busy', `A restore is replacing ${project.name}'s database right now. Run this again when it has finished.`);
      }
    }
    const login = await this.login(project);

    const hits = guardHits(analysis, req.sql, project.majorVersion, req.readOnly);
    if (hits.length > 0) {
      if (req.confirmName === undefined) {
        const [estimated, latest] = await Promise.all([
          estimateHits(this.o.config, login, analysis, hits),
          this.o.backups.latestSucceeded(project.id),
        ]);
        const guard: GuardReport = { hits: estimated, latestBackupAt: latest ? (latest.finishedAt ?? latest.startedAt).toISOString() : null };
        throw new AppError(409, 'needs_confirmation', 'This query could remove data. Type the project name to run it.', { guard });
      }
      if (req.confirmName !== project.name) throw new AppError(400, 'confirm_mismatch', 'Type the project name exactly to run it anyway.');
      await audit(this.o.meta, {
        action: 'sql.guard_override', target: project.name, ip: ctx.ip,
        detail: { kinds: hits.map((h) => h.kind), sql: cutUtf8(hits.map((h) => h.text).join(';\n'), AUDIT_SQL_BYTES) },
      });
    }
    if (!req.readOnly) {
      await audit(this.o.meta, {
        action: 'sql.run', target: project.name, ip: ctx.ip,
        detail: { statements: analysis.ok ? analysis.statements.length : 1, sql: cutUtf8(req.sql, AUDIT_SQL_BYTES) },
      });
    }

    // Checked last, with no await before the runner takes the slot: from there on a closed request cancels the run.
    if (ctx.gone?.()) throw new AppError(400, 'client_closed', 'The request was closed before the query started.');
    const result = await this.o.runner.run(
      { projectName: project.name, connectionLimit: project.connectionLimit, login, timeoutMs: this.timeoutMs(project) },
      { runId: req.runId, text: req.sql, readOnly: req.readOnly, analysis },
    );
    const last = result.statements[result.statements.length - 1];
    // The run is over and may have changed data: a failure here must not read as a failed run, which invites another go.
    await this.o.history.add(project.id, {
      sql: req.sql, readOnly: req.readOnly, status: result.status, durationMs: result.durationMs,
      rowCount: last?.rowCount ?? result.rows?.rows.length ?? null, error: result.error?.message ?? null,
    }).catch((e: unknown) => this.o.logger.error(`Could not add a run to ${project.name}'s query history: ${(e as Error).message}`));
    return result;
  }

  async cancel(name: string, runId: string): Promise<boolean> {
    const project = await this.o.projects.getReady(name);
    const found = await this.o.runner.cancel(project.name, runId);
    if (!found) throw new AppError(404, 'not_running', 'That query isn’t running.');
    return true;
  }

  async explain(name: string, sql: string): Promise<SqlExplainResult> {
    const project = await this.o.projects.getReady(name);
    const analysis = await analyzeSql(sql);
    return this.reading(project, (login) => explain(this.o.config, login, analysis, this.timeoutMs(project)));
  }

  async schema(name: string): Promise<SqlSchema> {
    const project = await this.o.projects.getReady(name);
    try {
      return await this.reading(project, (login) => readSchema(this.o.config, login));
    } catch (e) {
      if (e instanceof AppError || !isQueryFailure(e)) throw e;
      throw new AppError(502, 'schema_failed', `Couldn't read the tables: ${(e as Error).message}`);
    }
  }

  /** One page of a table, for the Tables page. */
  async browse(name: string, req: TableRowsRequest): Promise<TableRowsResult> {
    const project = await this.o.projects.getReady(name);
    try {
      return await this.reading(project, (login) => browseTable(this.o.config, login, req, this.timeoutMs(project)));
    } catch (e) {
      if (e instanceof ResultTooLargeError) throw new AppError(409, 'too_large', 'These rows are too large to show. Use the SQL editor and pick fewer columns.');
      throw e;
    }
  }

  /** One plain SELECT, up to 100,000 rows, in a read-only session; a query failing before its first row is 422. */
  async exportQuery(name: string, sql: string, format: 'csv' | 'json'): Promise<{ stream: Readable; filename: string; contentType: string }> {
    const project = await this.o.projects.getReady(name);
    const analysis: Analysis = await analyzeSql(sql);
    const statement = analysis.ok && analysis.statements.length === 1 && analysis.statements[0]!.plainRead ? analysis.statements[0]! : null;
    if (!statement) throw new AppError(400, 'not_exportable', 'Export runs one SELECT on its own. Run it alone, then export.');
    try {
      const { stream } = await this.reading(project, (login) => exportQuery(this.o.config, login, statement, { format, timeoutMs: this.timeoutMs(project) }));
      return {
        stream, filename: `${project.name}-${stamp(new Date())}.${format}`,
        contentType: format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8',
      };
    } catch (e) {
      if (e instanceof AppError || !isQueryFailure(e)) throw e;
      const sqlError = toSqlError(e, statement, true);
      throw new AppError(422, 'query_failed', sqlError.message, { sqlError });
    }
  }

  async listSaved(name: string): Promise<SavedQuery[]> {
    return this.o.saved.list((await this.o.projects.getReady(name)).id);
  }

  async createSaved(name: string, body: { name: string; sql: string }): Promise<SavedQuery> {
    return this.o.saved.create((await this.o.projects.getReady(name)).id, body.name, body.sql);
  }

  async updateSaved(name: string, id: number, patch: { name?: string; sql?: string }): Promise<SavedQuery> {
    return this.o.saved.update((await this.o.projects.getReady(name)).id, id, patch);
  }

  async deleteSaved(name: string, id: number): Promise<void> {
    await this.o.saved.delete((await this.o.projects.getReady(name)).id, id);
  }

  async history(name: string, o: { before?: number; limit: number }): Promise<SqlHistoryPage> {
    return this.o.history.page((await this.o.projects.getReady(name)).id, o);
  }
}
