import { performance } from 'node:perf_hooks';
import type pg from 'pg';
import Cursor from 'pg-cursor';
import type { SqlColumn, SqlError, SqlRowSet, SqlRunResult, SqlStatementResult } from '@basalt/shared';
import type { Config } from '../config.js';
import { AppError } from '../errors.js';
import { projectLoginMessage } from '../projects/login-errors.js';
import type { AdminPools } from '../servers/admin-pools.js';
import { codePointToCharOffset, type Analysis } from './analyze.js';
import { connectAsProject, type ProjectLogin } from './connect.js';
import { typeLabel } from './types.js';

export const GRID_ROWS = 1000;
export const FETCH_BATCH = 200;
export const CELL_CHARS = 10_000;
export const RESULT_CHARS = 4_000_000;
export const NOTICE_LIMIT = 20;
export const LOCK_TIMEOUT_MS = 10_000;
const NOTICE_CHARS = 500;
/** The first fetch is small, then batches shrink so one batch of raw (uncut) rows stays under about this many characters. */
const FIRST_BATCH = 20;
const RAW_BATCH_CHARS = 8_000_000;

export const TRANSACTION_CONTROL_MESSAGE =
  "BEGIN, COMMIT, ROLLBACK and savepoints can't run in a read-only tab: they would end its read-only transaction.";
const UNCLOSED_BEGIN = 'The run ended inside BEGIN with no COMMIT, so it was rolled back.';
const LOCK_HINT = "Another session holds a lock on this table. Basalt gives up after 10 s so your app isn't kept waiting; try again at a quieter time.";

export interface RunTarget { projectName: string; connectionLimit: number; login: ProjectLogin; timeoutMs: number }
export interface RunInput { runId: string; text: string; readOnly: boolean; analysis: Analysis }

interface Stmt { index: number; text: string; offset: number; transactionKind: string | null }
interface Executed { fields: Array<{ name: string; dataTypeID: number }>; rows: Array<Array<string | null>>; command: string | null; rowCount: number | null; truncated: boolean; cellsCut: boolean }

const OPENS = new Set(['TRANS_STMT_BEGIN', 'TRANS_STMT_START']);
const CLOSES = new Set(['TRANS_STMT_COMMIT', 'TRANS_STMT_ROLLBACK', 'TRANS_STMT_PREPARE', 'TRANS_STMT_COMMIT_PREPARED', 'TRANS_STMT_ROLLBACK_PREPARED']);
/** Every value as Postgres's own text: no number, date or JSON parsing, so nothing loses digits or shape. */
const RAW_TEXT = { getTypeParser: () => (v: string) => v } as unknown as pg.CustomTypesConfig;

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

  constructor(private readonly o: { config: Config; pools: AdminPools; clock?: () => number; lockTimeoutMs?: number }) {
    this.now = o.clock ?? (() => performance.now());
    this.lockTimeoutMs = o.lockTimeoutMs ?? LOCK_TIMEOUT_MS;
  }

  /** Never throws for a Postgres or login failure (those are status 'error'); throws AppError for a refused request. */
  async run(target: RunTarget, input: RunInput): Promise<SqlRunResult> {
    const started = this.now();
    const stmts: Stmt[] = input.analysis.ok
      ? input.analysis.statements
      : [{ index: 0, text: input.text, offset: 0, transactionKind: null }];
    if (input.readOnly && stmts.some((s) => s.transactionKind)) throw new AppError(400, 'transaction_control', TRANSACTION_CONTROL_MESSAGE);
    const exportable = input.analysis.ok && input.analysis.statements.length === 1 && input.analysis.statements[0]!.plainRead;
    const base = { statements: [] as SqlStatementResult[], rows: null, notices: [] as string[], rolledBack: false, exportable };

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

    const notices: string[] = [];
    client.on('notice', (m: { severity?: string; message?: string }) => {
      if (notices.length < NOTICE_LIMIT) notices.push(`${m.severity ?? 'NOTICE'}: ${m.message ?? ''}`.slice(0, NOTICE_CHARS));
    });
    try {
      const out = await this.execute(client, stmts, input.readOnly);
      let rows: SqlRowSet | null = null;
      if (!out.error && out.rowSet) {
        const labels = await this.typeLabels(client, out.rowSet.fields.map((f) => f.dataTypeID));
        const columns: SqlColumn[] = out.rowSet.fields.map((f) => ({ name: f.name, type: labels.get(f.dataTypeID) ?? String(f.dataTypeID) }));
        rows = { statementIndex: out.rowSet.statementIndex, columns, rows: out.rowSet.rows, truncated: out.rowSet.truncated, cellsCut: out.rowSet.cellsCut };
      }
      if (out.unclosed && !out.error) notices.push(UNCLOSED_BEGIN);
      return {
        status: out.error ? 'error' : 'ok', statements: out.statements, rows, error: out.error,
        durationMs: this.now() - started, notices, rolledBack: out.rolledBack, exportable,
      };
    } finally {
      await client.end().catch(() => {});
    }
  }

  /** The statements, grouped into transactions as ruling 2 and 3 say. */
  private async execute(client: pg.Client, stmts: Stmt[], readOnly: boolean): Promise<{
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
    for (;;) {
      const want = Math.min(batch, GRID_ROWS + 1 - rows.length);
      const got = await read(want);
      if (got.result) result = got.result;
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
    return {
      fields: (result?.fields ?? []).map((f) => ({ name: f.name, dataTypeID: f.dataTypeID })),
      rows, command: result?.command ?? null, rowCount: done ? (result?.rowCount ?? null) : null, truncated, cellsCut,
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

interface PgError { message?: string; code?: string; detail?: string; hint?: string; position?: string }

function toSqlError(e: unknown, s: Stmt | null, readOnly: boolean): SqlError {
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
