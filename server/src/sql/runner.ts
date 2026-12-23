import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';
import Cursor from 'pg-cursor';
import type { SqlColumn, SqlError, SqlRowSet, SqlRunResult, SqlStatementResult } from '@basalt/shared';
import type { Config } from '../config.js';
import { AppError } from '../errors.js';
import { projectLoginMessage } from '../projects/login-errors.js';
import type { AdminPools } from '../servers/admin-pools.js';
import { codePointToCharOffset, type Analysis } from './analyze.js';
import { connectAsProject, RAW_TEXT, type ProjectLogin } from './connect.js';
import { typeLabel } from './types.js';

export const GRID_ROWS = 1000;
export const FETCH_BATCH = 200;
export const CELL_CHARS = 10_000;
export const RESULT_CHARS = 4_000_000;
export const NOTICE_LIMIT = 20;
export const LOCK_TIMEOUT_MS = 10_000;
export const MAX_RUNS_PER_PROJECT = 3;
const NOTICE_CHARS = 500;
/** The first fetch is small, then batches shrink so one batch of raw (uncut) rows stays under about this many characters. */
const FIRST_BATCH = 20;
const RAW_BATCH_CHARS = 8_000_000;

export const TRANSACTION_CONTROL_MESSAGE =
  "BEGIN, COMMIT, ROLLBACK and savepoints can't run in a read-only tab: they would end its read-only transaction.";
const UNCLOSED_BEGIN = 'The run ended inside BEGIN with no COMMIT, so it was rolled back.';
const LOCK_HINT = "Another session holds a lock on this table. Basalt gives up after 10 s so your app isn't kept waiting; try again at a quieter time.";

export interface RunTarget { projectName: string; connectionLimit: number; login: ProjectLogin; timeoutMs: number }

/** The one session a run opened: a cancel signals only a backend matching all three, so a reused pid is never hit. */
export interface RunSession { pid: number; appName: string; role: string }

/** pg_cancel_backend for the session `s` names, through the admin pool; true when such a session existed. */
export async function signalCancel(pool: pg.Pool, s: RunSession): Promise<boolean> {
  const { rows } = await pool.query<{ ok: boolean | null }>(
    `select pg_catalog.pg_cancel_backend(a.pid) as ok from pg_catalog.pg_stat_activity a
     where a.pid operator(pg_catalog.=) $1 and a.application_name operator(pg_catalog.=) $2 and a.usename operator(pg_catalog.=) $3`,
    [s.pid, s.appName, s.role],
  );
  return rows.some((r) => r.ok === true);
}

interface ActiveRun {
  session: RunSession | null; major: number; stop: 'cancelled' | 'timeout' | null; finished: boolean;
  /** Re-sends the cancel until the run ends (see halt). */
  halting: Promise<void> | null;
}
/** A signal that reaches the backend while it is idle (its statement still on the way) is lost, so halt re-sends. */
const RESIGNAL_MS = 250;
const RESIGNAL_FOR_MS = 15_000;
export interface RunInput { runId: string; text: string; readOnly: boolean; analysis: Analysis }

const runKey = (project: string, runId: string) => `${project}\u0000${runId}`;

interface Stmt { index: number; text: string; offset: number; transactionKind: string | null }
interface Executed { fields: Array<{ name: string; dataTypeID: number }>; rows: Array<Array<string | null>>; command: string | null; rowCount: number | null; truncated: boolean; cellsCut: boolean }

const OPENS = new Set(['TRANS_STMT_BEGIN', 'TRANS_STMT_START']);
const CLOSES = new Set(['TRANS_STMT_COMMIT', 'TRANS_STMT_ROLLBACK', 'TRANS_STMT_PREPARE', 'TRANS_STMT_COMMIT_PREPARED', 'TRANS_STMT_ROLLBACK_PREPARED']);

/** Cuts at `max` UTF-16 units without leaving half a surrogate pair. */
function cutCell(v: string): string {
  let end = CELL_CHARS;
  const c = v.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--;
  return v.slice(0, end);
}

export class SqlRunner {
  private readonly now: () => number;
  private readonly lockTimeoutMs: number;
  private readonly active = new Map<string, ActiveRun>();
  private stopping = false;

  constructor(private readonly o: { config: Config; pools: AdminPools; clock?: () => number; lockTimeoutMs?: number }) {
    this.now = o.clock ?? (() => performance.now());
    this.lockTimeoutMs = o.lockTimeoutMs ?? LOCK_TIMEOUT_MS;
  }

  activeCount(projectName: string): number {
    const prefix = runKey(projectName, '');
    let n = 0;
    for (const k of this.active.keys()) if (k.startsWith(prefix)) n++;
    return n;
  }

  /** True when a run by that id was going (it is marked cancelled even if its session wasn't open yet). */
  async cancel(projectName: string, runId: string): Promise<boolean> {
    const run = this.active.get(runKey(projectName, runId));
    if (!run) return false;
    await this.halt(run, 'cancelled');
    return true;
  }

  /** Cancels every active run and waits for them to end; run() refuses from now on. */
  async stop(): Promise<void> {
    this.stopping = true;
    const runs = [...this.active.values()];
    await Promise.all(runs.map((r) => this.halt(r, 'cancelled')));
    await Promise.all(runs.map((r) => r.halting));
  }

  /**
   * Marks the run stopped (the statement loop checks this between statements) and signals its session, then keeps
   * re-signalling every RESIGNAL_MS in the background until the run ends: a signal that lands just before the
   * statement reaches Postgres does nothing. Resolves after the first signal.
   */
  private async halt(run: ActiveRun, why: 'cancelled' | 'timeout'): Promise<void> {
    run.stop ??= why;
    const signal = async () => {
      if (run.session && !run.finished) await signalCancel(this.o.pools.get(run.major), run.session).catch(() => false);
    };
    await signal();
    run.halting ??= (async () => {
      const until = Date.now() + RESIGNAL_FOR_MS;
      while (!run.finished && Date.now() < until) {
        await sleep(RESIGNAL_MS);
        await signal();
      }
    })();
  }

  /** Never throws for a Postgres or login failure (those are status 'error'); throws AppError for a refused request. */
  async run(target: RunTarget, input: RunInput): Promise<SqlRunResult> {
    const stmts: Stmt[] = input.analysis.ok
      ? input.analysis.statements
      : [{ index: 0, text: input.text, offset: 0, transactionKind: null }];
    if (input.readOnly && stmts.some((s) => s.transactionKind)) throw new AppError(400, 'transaction_control', TRANSACTION_CONTROL_MESSAGE);
    if (this.stopping) throw new AppError(503, 'shutting_down', 'Basalt is shutting down.');
    const key = runKey(target.projectName, input.runId);
    if (this.active.has(key)) throw new AppError(409, 'busy', 'That run is already going.');
    if (this.activeCount(target.projectName) >= MAX_RUNS_PER_PROJECT) {
      throw new AppError(409, 'too_many_runs', `${MAX_RUNS_PER_PROJECT} queries are already running in ${target.projectName}. Wait for one to finish, or cancel it.`);
    }
    // The slot is held from before connecting, so a burst of requests can't slip past the cap.
    const run: ActiveRun = { session: null, major: target.login.major, stop: null, finished: false, halting: null };
    this.active.set(key, run);
    const timer = setTimeout(() => { void this.halt(run, 'timeout'); }, target.timeoutMs);
    try {
      return await this.runRegistered(target, input, stmts, run);
    } finally {
      run.finished = true;
      clearTimeout(timer);
      this.active.delete(key);
    }
  }

  private async runRegistered(target: RunTarget, input: RunInput, stmts: Stmt[], run: ActiveRun): Promise<SqlRunResult> {
    const started = this.now();
    const exportable = input.analysis.ok && input.analysis.statements.length === 1 && input.analysis.statements[0]!.plainRead;
    const base = { statements: [] as SqlStatementResult[], statementCount: stmts.length, rows: null, notices: [] as string[], rolledBack: false, exportable };

    let client: pg.Client;
    try {
      client = await connectAsProject(this.o.config, target.login, {
        applicationName: `basalt-sql-${input.runId}`, statementTimeoutMs: target.timeoutMs, lockTimeoutMs: this.lockTimeoutMs,
      });
    } catch (e) {
      const message = projectLoginMessage(e, { name: target.projectName, roleName: target.login.user, connectionLimit: target.connectionLimit })
        ?? `Postgres ${target.login.major} isn't reachable right now.`;
      return {
        ...base, status: 'error', durationMs: this.now() - started,
        error: { kind: 'login', message, detail: null, hint: null, code: null, statementIndex: null, position: null },
      };
    }

    run.session = { pid: (client as unknown as { processID: number }).processID, appName: `basalt-sql-${input.runId}`, role: target.login.user };
    const notices: string[] = [];
    client.on('notice', (m: { severity?: string; message?: string }) => {
      if (notices.length < NOTICE_LIMIT) notices.push(`${m.severity ?? 'NOTICE'}: ${m.message ?? ''}`.slice(0, NOTICE_CHARS));
    });
    try {
      const out = await this.execute(client, stmts, input.readOnly, run);
      if (out.error && run.stop === null && out.error.code === '57014' && /statement timeout/.test(out.error.message)) run.stop = 'timeout';
      if (out.error && run.stop !== null) out.error = stopError(run.stop, target, out.error.statementIndex);
      let rows: SqlRowSet | null = null;
      if (!out.error && out.rowSet) {
        const labels = await this.typeLabels(client, out.rowSet.fields.map((f) => f.dataTypeID));
        const columns: SqlColumn[] = out.rowSet.fields.map((f) => ({ name: f.name, type: labels.get(f.dataTypeID) ?? String(f.dataTypeID) }));
        rows = { statementIndex: out.rowSet.statementIndex, columns, rows: out.rowSet.rows, truncated: out.rowSet.truncated, cellsCut: out.rowSet.cellsCut };
      }
      if (out.unclosed && !out.error) notices.push(UNCLOSED_BEGIN);
      const status = out.error?.kind === 'cancelled' ? 'cancelled' : out.error?.kind === 'timeout' ? 'timeout' : out.error ? 'error' : 'ok';
      return {
        status, statements: out.statements, statementCount: stmts.length, rows, error: out.error,
        durationMs: this.now() - started, notices, rolledBack: out.rolledBack, exportable,
      };
    } finally {
      await client.end().catch(() => {});
    }
  }

  /** The statements, grouped into transactions as ruling 2 and 3 say. */
  private async execute(client: pg.Client, stmts: Stmt[], readOnly: boolean, run: ActiveRun): Promise<{
    statements: SqlStatementResult[]; rowSet: (Executed & { statementIndex: number }) | null; error: SqlError | null;
    rolledBack: boolean; unclosed: boolean;
  }> {
    const mode = readOnly ? 'read_only' : stmts.some((s) => s.transactionKind) ? 'as_written' : stmts.length > 1 ? 'batch' : 'single';
    const statements: SqlStatementResult[] = [];
    let rowSet: (Executed & { statementIndex: number }) | null = null;
    let error: SqlError | null = null;
    let rolledBack = false;
    let open = false;

    try {
      if (mode === 'read_only') {
        await client.query('start transaction read only');
        await client.query('savepoint basalt_read_only');
      }
      if (mode === 'batch') await client.query('begin');
      for (const s of stmts) {
        // A cancel or the time limit that landed between statements: the session was idle, so nothing was signalled.
        if (run.stop !== null) { error = stopError(run.stop, null, s.index); break; }
        const t0 = this.now();
        try {
          const r = await this.statement(client, s.text);
          statements.push({ index: s.index, offset: s.offset, length: s.text.length, command: r.command, rowCount: r.rowCount, durationMs: this.now() - t0 });
          if (r.fields.length > 0) rowSet = { ...r, statementIndex: s.index };
          if (s.transactionKind && OPENS.has(s.transactionKind)) open = true;
          if (s.transactionKind && CLOSES.has(s.transactionKind)) open = false;
        } catch (e) {
          error = toSqlError(e, s, readOnly);
          break;
        }
      }
    } catch (e) {
      error ??= toSqlError(e, null, readOnly);
    }

    if (mode === 'read_only') {
      await client.query('rollback').catch(() => {});
    } else if (mode === 'batch') {
      if (error) {
        await client.query('rollback').catch(() => {});
        rolledBack = true;
      } else {
        try {
          await client.query('commit');
        } catch (e) {
          error = toSqlError(e, null, readOnly);      // a deferred constraint, say: COMMIT failing rolls back
          rolledBack = true;
        }
      }
    } else if (open) {
      await client.query('rollback').catch(() => {});
      rolledBack = true;
    }
    return { statements, rowSet: error ? null : rowSet, error, rolledBack, unclosed: open && !error };
  }

  /** One statement through a cursor (extended protocol: text Postgres reads as several commands is refused). */
  private async statement(client: pg.Client, text: string): Promise<Executed> {
    const cursor = client.query(new Cursor<Array<string | null>>(text, [], { rowMode: 'array', types: RAW_TEXT }));
    const read = (n: number) => new Promise<{ rows: Array<Array<string | null>>; result: pg.QueryResult | undefined }>((resolve, reject) => {
      cursor.read(n, (err, rows, result) => (err ? reject(err) : resolve({ rows, result })));
    });
    const rows: Array<Array<string | null>> = [];
    let result: pg.QueryResult | undefined;
    let chars = 0;
    let maxRaw = 1;
    let truncated = false;
    let cellsCut = false;
    let done = false;
    let batch = FIRST_BATCH;
    let total = 0;
    for (;;) {
      const want = Math.min(batch, GRID_ROWS + 1 - rows.length);
      const got = await read(want);
      if (got.result) result = got.result;
      total += got.rows.length;
      for (const raw of got.rows) {
        if (rows.length >= GRID_ROWS) { truncated = true; break; }
        let rawLen = 0;
        let cutLen = 0;
        const row = raw.map((v) => {
          if (v === null) return null;
          rawLen += v.length;
          let cell = v;
          if (v.length > CELL_CHARS) { cell = cutCell(v); cellsCut = true; }
          cutLen += cell.length;
          return cell;
        });
        if (chars + cutLen > RESULT_CHARS) { truncated = true; break; }
        chars += cutLen;
        maxRaw = Math.max(maxRaw, rawLen);
        rows.push(row);
      }
      if (got.rows.length < want) { done = true; break; }
      if (truncated) break;
      batch = Math.max(1, Math.min(FETCH_BATCH, Math.floor(RAW_BATCH_CHARS / maxRaw)));
    }
    if (!done) await new Promise<void>((resolve) => cursor.close(() => resolve()));
    const fields = (result?.fields ?? []).map((f) => ({ name: f.name, dataTypeID: f.dataTypeID }));
    // Postgres counts each read of a cursor on its own, so for rows the count is what was read in all.
    const counted = result?.rowCount ?? null;
    return {
      fields, rows, command: result?.command ?? null,
      rowCount: !done || counted === null ? null : fields.length > 0 ? total : counted, truncated, cellsCut,
    };
  }

  /** Type names for the result's columns, from the project's own catalog (domains and enums live there). */
  private async typeLabels(client: pg.Client, oids: number[]): Promise<Map<number, string>> {
    const labels = new Map<number, string>();
    try {
      const { rows } = await client.query<{ oid: string; name: string }>(
        `select t.oid::pg_catalog.int8::pg_catalog.text as oid, pg_catalog.format_type(t.oid, NULL) as name
         from pg_catalog.pg_type t where t.oid operator(pg_catalog.=) any ($1::pg_catalog.oid[])`,
        [[...new Set(oids)]],
      );
      for (const r of rows) labels.set(Number(r.oid), typeLabel(r.name));
    } catch {
      // Labels are cosmetic: the caller falls back to the type's number.
    }
    return labels;
  }
}

/** The error a cancelled or timed-out run reports. `target` null: a placeholder the caller replaces. */
function stopError(why: 'cancelled' | 'timeout', target: RunTarget | null, statementIndex: number | null = null): SqlError {
  const base = { detail: null, code: '57014', statementIndex, position: null };
  if (why === 'cancelled') return { kind: 'cancelled', message: 'Cancelled.', hint: null, ...base };
  const s = target ? Math.round(target.timeoutMs / 1000) : 0;
  return {
    kind: 'timeout', message: `Stopped after ${s} s, the project's query time limit.`,
    hint: target ? `Change the limit in ${target.projectName}'s Settings.` : null, ...base,
  };
}

interface PgError { message?: string; code?: string; detail?: string; hint?: string; position?: string }

/** A pg error as the editor shows it; `s` maps Postgres's position (characters, 1-based) into the run text. */
export function toSqlError(e: unknown, s: Pick<Stmt, 'index' | 'text' | 'offset'> | null, readOnly: boolean): SqlError {
  const d = (e ?? {}) as PgError;
  const code = typeof d.code === 'string' && /^[0-9A-Z]{5}$/.test(d.code) ? d.code : null;
  const position = s && d.position ? s.offset + codePointToCharOffset(s.text, Number(d.position) - 1) : null;
  const where = { code, statementIndex: s?.index ?? null, position };
  if (readOnly && code === '25006') {
    return { kind: 'read_only', message: 'Not changed: this tab is read-only', detail: d.message ?? null, hint: 'Switch the tab to Read & write to change data.', ...where };
  }
  return {
    kind: 'postgres', message: d.message ?? String(e), detail: d.detail ?? null,
    hint: code === '55P03' ? LOCK_HINT : (d.hint ?? null), ...where,
  };
}
