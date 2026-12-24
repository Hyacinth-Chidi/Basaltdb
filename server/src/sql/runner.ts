import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import type { SqlColumn, SqlError, SqlRowSet, SqlRunResult, SqlStatementResult } from '@basalt/shared';
import type { Config } from '../config.js';
import { AppError } from '../errors.js';
import { projectLoginMessage } from '../projects/login-errors.js';
import type { AdminPools } from '../servers/admin-pools.js';
import type { ServerRef } from '../servers/ref.js';
import { codePointToCharOffset, type Analysis, type AnalyzedStatement } from './analyze.js';
import { connectAsProject, extendedQuery, rowChars, type ProjectLogin } from './connect.js';
import { queryRows, ResultTooLargeError, wireOf, type RawRow } from './rows-query.js';
import { typeLabel } from './types.js';

export const GRID_ROWS = 1000;
export const FETCH_BATCH = 200;
export const CELL_CHARS = 10_000;
export const RESULT_CHARS = 4_000_000;
export const NOTICE_LIMIT = 20;
export const LOCK_TIMEOUT_MS = 10_000;
export const MAX_RUNS_PER_PROJECT = 3;
const NOTICE_CHARS = 500;
/** The first fetch is small, then batches shrink so one batch of raw (uncut) rows is about this many characters at most. */
const FIRST_BATCH = 20;
const RAW_BATCH_CHARS = 8_000_000;

export const TRANSACTION_CONTROL_MESSAGE =
  "BEGIN, COMMIT, ROLLBACK and savepoints can't run in a read-only tab: they would end its read-only transaction.";
const COPY_MESSAGE = "COPY … TO STDOUT and FROM STDIN move data through the program that runs them, so they can't run here. Use Export CSV, or psql.";
const UNCLOSED_BEGIN = 'The run ended inside a transaction with no COMMIT, so what ran in that transaction was rolled back.';
const stoppedNote = (rows: number) => `The query was stopped after its first ${rows.toLocaleString('en-US')} rows, so the functions it calls did not run for the rest.`;
const UNCHECKABLE = 'Stopped: a statement before this one changed how Postgres reads text (standard_conforming_strings or client_encoding), so Basaltdb can’t check what follows.';
const LOST_HINT = 'The connection to Postgres was lost, so this may or may not have been kept. Check before you run it again.';
const LOCK_HINT = "Another session holds a lock on this table. Basaltdb gives up after 10 s so your app isn't kept waiting; try again at a quieter time.";

export interface RunTarget { projectName: string; connectionLimit: number; login: ProjectLogin; timeoutMs: number }

/**
 * The one session a run opened: a signal reaches only a backend matching all three, so a reused pid is never hit.
 * `startedAt` is backend_start as seconds in text. (Its application_name would do too, but a script may change it.)
 */
export interface RunSession { pid: number; startedAt: string; role: string }

const SIGNALS = { cancel: 'pg_cancel_backend', terminate: 'pg_terminate_backend' } as const;
/** Cancels or ends the session `s` names, through the admin pool; true when such a session existed. */
export async function signalSession(pool: pg.Pool, s: RunSession, how: keyof typeof SIGNALS): Promise<boolean> {
  const { rows } = await pool.query<{ ok: boolean | null }>(
    `select pg_catalog.${SIGNALS[how]}(a.pid) as ok from pg_catalog.pg_stat_activity a
     where a.pid operator(pg_catalog.=) $1 and a.usename operator(pg_catalog.=) $2
       and pg_catalog.extract('epoch', a.backend_start) operator(pg_catalog.=) $3::pg_catalog.numeric`,
    [s.pid, s.role, s.startedAt],
  );
  return rows.some((r) => r.ok === true);
}

/** Not an answer from Postgres: the connection went, and with it whether the last thing sent was done. */
const isLost = (e: unknown): boolean => !(e instanceof pg.DatabaseError || e instanceof ResultTooLargeError);

/** Why a run can't start at all, or null. */
export function refusal(analysis: Analysis, readOnly: boolean): AppError | null {
  if (!analysis.ok) return null;
  if (readOnly && analysis.statements.some((s) => s.transactionKind)) return new AppError(400, 'transaction_control', TRANSACTION_CONTROL_MESSAGE);
  if (analysis.statements.some((s) => s.clientCopy)) return new AppError(400, 'copy_stream', COPY_MESSAGE);
  return null;
}

interface ActiveRun {
  session: RunSession | null;
  /** Closes the run's connection from this side. */
  drop: (() => void) | null;
  server: ServerRef; stop: 'cancelled' | 'timeout' | null; finished: boolean;
  /** Re-sends the cancel until the run ends (see halt). */
  halting: Promise<void> | null;
}
/** A signal that reaches the backend while it is idle (its statement still on the way) is lost, so halt re-sends. */
const RESIGNAL_MS = 250;
/** Cancelling is given this long; then the session is ended. Short enough for a shutdown (Docker waits 10 s). */
const HALT_MS = 5000;
export interface RunInput { runId: string; text: string; readOnly: boolean; analysis: Analysis }

const runKey = (project: string, runId: string) => `${project}\u0000${runId}`;

type Stmt = Pick<AnalyzedStatement, 'index' | 'text' | 'offset' | 'type' | 'callsFunction'>;
interface Executed { fields: Array<{ name: string; dataTypeID: number }>; rows: RawRow[]; command: string | null; rowCount: number | null; truncated: boolean; cellsCut: boolean }

/** At most CELL_CHARS UTF-16 units, without leaving half a surrogate pair. */
function cutText(v: string): string {
  if (v.length <= CELL_CHARS) return v;
  let end = CELL_CHARS;
  const c = v.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--;
  // Through bytes and back: a plain slice keeps the whole value in memory for as long as the piece lives.
  return Buffer.from(v.slice(0, end), 'utf16le').toString('utf16le');
}

export class SqlRunner {
  private readonly now: () => number;
  private readonly lockTimeoutMs: number;
  private readonly haltMs: number;
  private readonly active = new Map<string, ActiveRun>();
  private stopping = false;

  constructor(private readonly o: { config: Config; pools: AdminPools; clock?: () => number; lockTimeoutMs?: number; haltMs?: number }) {
    this.now = o.clock ?? (() => performance.now());
    this.lockTimeoutMs = o.lockTimeoutMs ?? LOCK_TIMEOUT_MS;
    this.haltMs = o.haltMs ?? HALT_MS;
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
   * statement reaches Postgres does nothing. A function can catch a cancel and carry on, so after HALT_MS the session
   * itself is ended, on both sides. Resolves after the first signal.
   */
  private async halt(run: ActiveRun, why: 'cancelled' | 'timeout'): Promise<void> {
    run.stop ??= why;
    const signal = async (how: 'cancel' | 'terminate') => {
      if (run.session && !run.finished) await signalSession(this.o.pools.get(run.server), run.session, how).catch(() => false);
    };
    await signal('cancel');
    run.halting ??= (async () => {
      const until = Date.now() + this.haltMs;
      while (!run.finished && Date.now() < until) {
        await sleep(RESIGNAL_MS);
        await signal('cancel');
      }
      if (run.finished) return;
      await signal('terminate');
      run.drop?.();
    })();
  }

  /** Never throws for a Postgres or login failure (those are status 'error'); throws AppError for a refused request. */
  async run(target: RunTarget, input: RunInput): Promise<SqlRunResult> {
    const stmts: Stmt[] = input.analysis.ok
      ? input.analysis.statements
      : [{ index: 0, text: input.text, offset: 0, type: '', callsFunction: false }];
    const refused = refusal(input.analysis, input.readOnly);
    if (refused) throw refused;
    if (this.stopping) throw new AppError(503, 'shutting_down', 'Basaltdb is shutting down.');
    const key = runKey(target.projectName, input.runId);
    if (this.active.has(key)) throw new AppError(409, 'busy', 'That run is already going.');
    if (this.activeCount(target.projectName) >= MAX_RUNS_PER_PROJECT) {
      throw new AppError(409, 'too_many_runs', `${MAX_RUNS_PER_PROJECT} queries are already running in ${target.projectName}. Wait for one to finish, or cancel it.`);
    }
    // The slot is held from before connecting, so a burst of requests can't slip past the cap.
    const run: ActiveRun = { session: null, drop: null, server: target.login.connected?.server ?? target.login.major, stop: null, finished: false, halting: null };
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
        ?? `${target.login.connected ? `${target.projectName}'s server` : `Postgres ${target.login.major}`} isn't reachable right now.`;
      return {
        ...base, status: 'error', durationMs: this.now() - started,
        error: { kind: 'login', message, detail: null, hint: null, code: null, statementIndex: null, position: null },
      };
    }

    run.drop = () => wireOf(client).stream.destroy();
    const notices: string[] = [];
    client.on('notice', (m: { severity?: string; message?: string }) => {
      if (notices.length < NOTICE_LIMIT) notices.push(`${m.severity ?? 'NOTICE'}: ${m.message ?? ''}`.slice(0, NOTICE_CHARS));
    });
    try {
      const [me] = await extendedQuery(client,
        `select pg_catalog.pg_backend_pid()::pg_catalog.text, pg_catalog.extract('epoch', a.backend_start)::pg_catalog.text
         from pg_catalog.pg_stat_activity a where a.pid operator(pg_catalog.=) pg_catalog.pg_backend_pid()`).catch(() => []);
      if (me?.[0] && me[1]) run.session = { pid: Number(me[0]), startedAt: me[1], role: target.login.user };
      const out = await this.execute(client, stmts, input, run);
      if (out.error && run.stop === null && out.error.code === '57014' && /statement timeout/.test(out.error.message)) run.stop = 'timeout';
      if (out.error && run.stop !== null) out.error = stopError(run.stop, target, out.error.statementIndex);
      let rows: SqlRowSet | null = null;
      if (!out.error && out.rowSet) {
        const labels = await this.typeLabels(client, out.rowSet.fields.map((f) => f.dataTypeID));
        const columns: SqlColumn[] = out.rowSet.fields.map((f) => ({ name: f.name, type: labels.get(f.dataTypeID) ?? String(f.dataTypeID) }));
        rows = { statementIndex: out.rowSet.statementIndex, columns, rows: out.rowSet.rows, truncated: out.rowSet.truncated, cellsCut: out.rowSet.cellsCut };
      }
      if (out.unclosed && !out.error) notices.push(UNCLOSED_BEGIN);
      if (out.stoppedAfter !== null && !input.readOnly) notices.push(stoppedNote(out.stoppedAfter));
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
  private async execute(client: pg.Client, stmts: Stmt[], { readOnly, analysis }: RunInput, run: ActiveRun): Promise<{
    statements: SqlStatementResult[]; rowSet: (Executed & { statementIndex: number }) | null; error: SqlError | null;
    rolledBack: boolean; unclosed: boolean;
    /** Rows after which a SELECT that calls functions was stopped at the grid's limits, with more to come. */
    stoppedAfter: number | null;
  }> {
    const mode = readOnly ? 'read_only' : analysis.ok && analysis.statements.some((s) => s.transactionKind) ? 'as_written' : stmts.length > 1 ? 'batch' : 'single';
    const statements: SqlStatementResult[] = [];
    let rowSet: (Executed & { statementIndex: number }) | null = null;
    let error: SqlError | null = null;
    let rolledBack = false;
    let stoppedAfter: number | null = null;
    /** The connection went where Postgres may already have kept something. */
    let unknown = false;
    const checkable = watchTextSettings(client);

    try {
      if (mode === 'read_only') {
        await client.query('start transaction read only');
        await client.query('savepoint basalt_read_only');
      }
      if (mode === 'batch') await client.query('begin');
      for (const s of stmts) {
        // A cancel or the time limit that landed between statements: the session was idle, so nothing was signalled.
        if (run.stop !== null) { error = stopError(run.stop, null, s.index); break; }
        if (!checkable()) { error = { kind: 'postgres', message: UNCHECKABLE, detail: null, hint: null, code: null, statementIndex: s.index, position: s.offset }; break; }
        const t0 = this.now();
        try {
          const r = await this.statement(client, s.text);
          statements.push({ index: s.index, offset: s.offset, length: s.text.length, command: r.command, rowCount: r.rowCount, durationMs: this.now() - t0 });
          if (r.fields.length > 0) rowSet = { ...r, statementIndex: s.index };
          if (r.truncated && r.rowCount === null && s.type === 'SelectStmt' && s.callsFunction) stoppedAfter = r.rows.length;
        } catch (e) {
          error = toSqlError(e, s, readOnly);
          // Several statements are kept only by the commit after the last one, so here nothing was.
          unknown = isLost(e) && (mode === 'single' || mode === 'as_written');
          break;
        }
      }
    } catch (e) {
      error ??= toSqlError(e, null, readOnly);
    }

    // Postgres's own word for it: COMMIT AND CHAIN, say, ends one transaction inside the next.
    const open = mode === 'as_written' && transactionStatus(client) !== 'I';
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
          unknown = isLost(e);
          rolledBack = !unknown;
        }
      }
    } else if (open) {
      await client.query('rollback').catch(() => {});
      rolledBack = !unknown;
    }
    if (error && unknown) error.hint = LOST_HINT;
    return { statements, rowSet: error ? null : rowSet, error, rolledBack, unclosed: open && !error, stoppedAfter };
  }

  /** One statement (extended protocol: text Postgres reads as several commands is refused), up to the grid's limits. */
  private async statement(client: pg.Client, text: string): Promise<Executed> {
    const rows: RawRow[] = [];
    let chars = 0;
    let widest = 1;
    let total = 0;
    let truncated = false;
    let cellsCut = false;
    const out = await queryRows(client, text, [], {
      // Cut as they arrive, so the whole values never pile up.
      onRow: (raw) => {
        total++;
        widest = Math.max(widest, rowChars(raw));
        if (truncated) return;
        if (rows.length >= GRID_ROWS) { truncated = true; return; }
        let cut = false;
        const row = raw.map((v) => {
          if (v === null || v.length <= CELL_CHARS) return v;
          cut = true;
          return cutText(v);
        });
        const n = rowChars(row);
        if (chars + n > RESULT_CHARS) { truncated = true; return; }
        chars += n;
        cellsCut ||= cut;
        rows.push(row);
      },
      next: () => {
        if (truncated) return 0;
        const batch = total === 0 ? FIRST_BATCH : Math.max(1, Math.min(FETCH_BATCH, Math.floor(RAW_BATCH_CHARS / widest)));
        return Math.min(batch, GRID_ROWS + 1 - rows.length);
      },
    });
    // Postgres counts each read of a result on its own, so for rows the count is what was read in all.
    const rowCount = out.stopped || out.rowCount === null ? null : out.fields.length > 0 ? total : out.rowCount;
    return { fields: out.fields, rows, command: out.command, rowCount, truncated, cellsCut };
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

/** Whether a transaction is open: 'I' idle, 'T' in one, 'E' in a failed one; null before the first command. */
const transactionStatus = (client: pg.Client): string | null =>
  (client as unknown as { getTransactionStatus(): string | null }).getTransactionStatus();

/**
 * False once the session's settings make Postgres read text differently from the checker: Postgres reports every
 * change of these two. (Both are set right when the session opens.)
 */
function watchTextSettings(client: pg.Client): () => boolean {
  const right: Record<string, string> = { standard_conforming_strings: 'on', client_encoding: 'UTF8' };
  const wrong = new Set<string>();
  wireOf(client).on('parameterStatus', (m: { parameterName: string; parameterValue: string }) => {
    const want = right[m.parameterName];
    if (want === undefined) return;
    if (m.parameterValue === want) wrong.delete(m.parameterName);
    else wrong.add(m.parameterName);
  });
  return () => wrong.size === 0;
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
  if (e instanceof ResultTooLargeError) {
    return {
      kind: 'postgres', message: e.message, detail: null, hint: 'Choose fewer columns, or show part of a long one with left(column, 1000).',
      code: null, statementIndex: s?.index ?? null, position: null,
    };
  }
  const d = (e ?? {}) as PgError;
  const code = typeof d.code === 'string' && /^[0-9A-Z]{5}$/.test(d.code) ? d.code : null;
  const position = s && d.position ? s.offset + codePointToCharOffset(s.text, Number(d.position) - 1) : null;
  const where = { code, statementIndex: s?.index ?? null, position };
  if (readOnly && code === '25006') {
    return { kind: 'read_only', message: 'Not changed: this tab is read-only', detail: d.message ?? null, hint: 'Switch the tab to Read & write to change data.', ...where };
  }
  return {
    kind: 'postgres', message: cutText(d.message ?? String(e)), detail: d.detail ? cutText(d.detail) : null,
    hint: code === '55P03' ? LOCK_HINT : d.hint ? cutText(d.hint) : null, ...where,
  };
}
